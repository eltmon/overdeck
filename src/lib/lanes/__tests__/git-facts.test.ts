/**
 * PAN-6481: a lane's git facts come from one `git status --porcelain=v2
 * --branch` with `--no-optional-locks`, and the cached reader reuses a real
 * read only while the disk fingerprint holds and the reuse window (60 s live,
 * 5 min settled) has not passed. Every test runs against a real temporary
 * repository; `now` is injected, so no timers are involved.
 *
 * Git runs isolated from the session running the tests: the git-guard PATH
 * segments are dropped and the agent/conversation ids deleted.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const saved = vi.hoisted(() => {
  const before = {
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  return before;
});

/** Argument lists of every promisified `execFile('git', ...)` the subject runs. */
const gitArgv = vi.hoisted(() => [] as string[][]);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const custom = (actual.execFile as unknown as Record<symbol, (...a: unknown[]) => unknown>)[promisify.custom]!;
  const execFile = Object.assign(
    (...args: unknown[]) => (actual.execFile as unknown as (...a: unknown[]) => unknown)(...args),
    {
      [promisify.custom]: (file: string, args: string[], options: unknown) => {
        if (file === 'git') gitArgv.push([...args]);
        return custom(file, args, options);
      },
    },
  );
  return { ...actual, execFile };
});

import type { LaneGitFacts } from '../types.js';
import {
  GIT_FACTS_REUSE_MS,
  SETTLED_GIT_FACTS_REUSE_MS,
  __resetLaneGitFactsCacheForTests,
  laneGitFingerprint,
  readLaneGitFacts,
  readLaneGitFactsCached,
} from '../git-facts.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'lane', GIT_AUTHOR_EMAIL: 'lane@example.test',
  GIT_COMMITTER_NAME: 'lane', GIT_COMMITTER_EMAIL: 'lane@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

let root: string;
let counter = 0;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A fresh repository on `main`; with one commit of `sub/file.txt` unless `withCommit` is false. */
function makeRepo(withCommit = true): string {
  const dir = join(root, `repo-${++counter}`);
  git(root, ['init', '--quiet', '-b', 'main', dir]);
  if (!withCommit) return dir;
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'file.txt'), 'one\n');
  git(dir, ['add', 'sub/file.txt']);
  git(dir, ['commit', '--quiet', '-m', 'first']);
  return dir;
}

function countingRunGit() {
  return vi.fn((cwd: string) => readLaneGitFacts(cwd));
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6481-git-facts-')));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  __resetLaneGitFactsCacheForTests();
});

describe('readLaneGitFacts', () => {
  it('reads branch, head, ahead and dirtiness from one git status', async () => {
    const repo = makeRepo();
    expect(await readLaneGitFacts(repo)).toEqual({
      branch: 'main',
      head: git(repo, ['rev-parse', 'HEAD']),
      ahead: null,
      dirty: false,
    });

    writeFileSync(join(repo, 'untracked.txt'), 'u\n');
    expect(await readLaneGitFacts(repo)).toMatchObject({ dirty: true });
  });

  it('answers null for a directory that is not a repository and for a repository with no commits', async () => {
    const plain = join(root, `plain-${++counter}`);
    mkdirSync(plain);
    expect(await readLaneGitFacts(plain)).toBeNull();
    expect(await readLaneGitFacts(makeRepo(false))).toBeNull();
  });

  it('leaves .git/index unchanged when a tracked file has a new mtime (--no-optional-locks)', async () => {
    const repo = makeRepo();
    gitArgv.length = 0;
    const index = join(repo, '.git', 'index');
    const past = new Date(Date.now() - 60_000);
    utimesSync(index, past, past);
    const indexBefore = statSync(index).mtimeMs;
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(repo, 'sub', 'file.txt'), future, future);

    expect(await readLaneGitFacts(repo)).toMatchObject({ dirty: false });
    expect(gitArgv).toEqual([['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--ignore-submodules=dirty']]);
    expect(statSync(index).mtimeMs).toBe(indexBefore);
  });
});

describe('readLaneGitFactsCached', () => {
  it('reuses a live read for 60 s and reads again when the window ends or HEAD moves', async () => {
    const repo = makeRepo();
    const runGit = countingRunGit();
    const now = 1_000_000;

    await readLaneGitFactsCached({ cwd: repo, need: 'live', now }, runGit);
    await readLaneGitFactsCached({ cwd: repo, need: 'live', now: now + GIT_FACTS_REUSE_MS - 1 }, runGit);
    expect(runGit).toHaveBeenCalledTimes(1);

    await readLaneGitFactsCached({ cwd: repo, need: 'live', now: now + GIT_FACTS_REUSE_MS }, runGit);
    expect(runGit).toHaveBeenCalledTimes(2);

    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'second']);
    const facts = await readLaneGitFactsCached({ cwd: repo, need: 'live', now: now + GIT_FACTS_REUSE_MS + 1 }, runGit);
    expect(runGit).toHaveBeenCalledTimes(3);
    expect(facts?.head).toBe(git(repo, ['rev-parse', 'HEAD']));
  });

  it('joins a read already running for the same directory', async () => {
    const repo = makeRepo();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runGit = vi.fn(async (cwd: string): Promise<LaneGitFacts | null> => {
      await gate;
      return readLaneGitFacts(cwd);
    });

    const first = readLaneGitFactsCached({ cwd: repo, need: 'live', now: 1 }, runGit);
    const second = readLaneGitFactsCached({ cwd: repo, need: 'live', now: 1 }, runGit);
    await vi.waitFor(() => expect(runGit).toHaveBeenCalledTimes(1));
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(runGit).toHaveBeenCalledTimes(1);
    expect(a).not.toBeNull();
    expect(b).toBe(a);
  });

  it('reuses a settled read for 5 min, but a live read only for 60 s', async () => {
    const repo = makeRepo();
    const runGit = countingRunGit();
    const now = 2_000_000;

    await readLaneGitFactsCached({ cwd: repo, need: 'settled', now }, runGit);
    await readLaneGitFactsCached({ cwd: repo, need: 'settled', now: now + SETTLED_GIT_FACTS_REUSE_MS - 1 }, runGit);
    expect(runGit).toHaveBeenCalledTimes(1);
    await readLaneGitFactsCached({ cwd: repo, need: 'settled', now: now + SETTLED_GIT_FACTS_REUSE_MS }, runGit);
    expect(runGit).toHaveBeenCalledTimes(2);

    __resetLaneGitFactsCacheForTests();
    runGit.mockClear();
    await readLaneGitFactsCached({ cwd: repo, need: 'live', now }, runGit);
    await readLaneGitFactsCached({ cwd: repo, need: 'settled', now: now + GIT_FACTS_REUSE_MS }, runGit);
    expect(runGit).toHaveBeenCalledTimes(2);
  });

  it('shows a nested tracked-file edit the fingerprint cannot see once the settled window ends', async () => {
    const repo = makeRepo();
    const runGit = countingRunGit();
    const now = 3_000_000;

    expect(await readLaneGitFactsCached({ cwd: repo, need: 'settled', now }, runGit)).toMatchObject({ dirty: false });
    const before = await laneGitFingerprint(repo);
    writeFileSync(join(repo, 'sub', 'file.txt'), 'two, longer\n');
    const after = await laneGitFingerprint(repo);
    expect(after).toEqual(before);

    const facts = await readLaneGitFactsCached({ cwd: repo, need: 'settled', now: now + SETTLED_GIT_FACTS_REUSE_MS }, runGit);
    expect(runGit).toHaveBeenCalledTimes(2);
    expect(facts).toMatchObject({ dirty: true });
  });

  it('reads once on a cold settled call: no zero-spawn path', async () => {
    const repo = makeRepo();
    const runGit = countingRunGit();

    expect(await readLaneGitFactsCached({ cwd: repo, need: 'settled', now: 1 }, runGit)).toMatchObject({ dirty: false });
    expect(runGit).toHaveBeenCalledTimes(1);
  });

  it('answers null for a missing directory without running git', async () => {
    const runGit = countingRunGit();

    expect(await readLaneGitFactsCached({ cwd: join(root, 'missing'), need: 'live', now: 1 }, runGit)).toBeNull();
    expect(runGit).not.toHaveBeenCalled();
  });
});
