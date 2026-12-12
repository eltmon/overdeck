/**
 * PAN-6185 WI-1: `git-dir-fs` reads a working tree's `.git` layout and HEAD
 * from disk with no git spawns, and answers the same sha as `git rev-parse
 * HEAD` for a primary checkout, a linked worktree, packed refs and a detached
 * HEAD. Unresolvable or unrecognized HEADs answer `sha: null` or `null`.
 *
 * The spawn ledger is installed in vi.hoisted, before the subject loads, and
 * reset right before each call under test (fixture git calls count too).
 * Fixture git runs isolated from the session running the tests: the
 * git-guard PATH segments are dropped and the agent/conversation ids deleted.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const saved = {
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  const ledger = (await import('../../../../tests/helpers/spawn-budget.js')).installSpawnLedger();
  return { saved, ledger };
});
const { ledger } = isolated;

import { readGitDirs, readHeadFs, resolveGitCommonDir } from '../git-dir-fs.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'fs', GIT_AUTHOR_EMAIL: 'fs@example.test',
  GIT_COMMITTER_NAME: 'fs', GIT_COMMITTER_EMAIL: 'fs@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const gitCount = () => ledger.count({ programs: ['git'] });

let root: string;
let primary: string;
let worktree: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6185-git-dir-fs-')));
  primary = join(root, 'primary');
  git(root, ['init', '--quiet', '-b', 'main', primary]);
  git(primary, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
  worktree = join(root, 'wt');
  git(primary, ['worktree', 'add', '--quiet', '-b', 'feature/x', worktree]);
  git(worktree, ['commit', '--quiet', '--allow-empty', '-m', 'on feature']);
  mkdirSync(join(root, 'plain'));
});

afterAll(() => {
  ledger.restore();
  rmSync(root, { recursive: true, force: true });
  process.env.PATH = isolated.saved.PATH;
  for (const key of ['OVERDECK_AGENT_ID', 'OVERDECK_CONVERSATION'] as const) {
    if (isolated.saved[key] === undefined) delete process.env[key];
    else process.env[key] = isolated.saved[key];
  }
});

describe('readGitDirs', () => {
  it('answers the primary checkout with gitDir === commonDir and linked: false', async () => {
    ledger.reset();
    const dirs = await readGitDirs(primary);
    expect(gitCount()).toBe(0);
    expect(dirs).toEqual({ gitDir: join(primary, '.git'), commonDir: join(primary, '.git'), linked: false });
  });

  it('answers a linked worktree with linked: true and the primary .git as commonDir', async () => {
    ledger.reset();
    const dirs = await readGitDirs(worktree);
    expect(gitCount()).toBe(0);
    expect(dirs?.linked).toBe(true);
    expect(dirs?.commonDir).toBe(resolve(primary, '.git'));
    expect(dirs?.gitDir).toBe(resolve(primary, '.git', 'worktrees', 'wt'));
  });

  it('answers null for a directory with no .git', async () => {
    ledger.reset();
    expect(await readGitDirs(join(root, 'plain'))).toBeNull();
    expect(gitCount()).toBe(0);
  });
});

describe('readHeadFs', () => {
  it('resolves a primary checkout branch to git rev-parse HEAD with 0 spawns', async () => {
    const expected = git(primary, ['rev-parse', 'HEAD']);
    ledger.reset();
    const head = await readHeadFs(primary);
    expect(gitCount()).toBe(0);
    expect(head).toEqual({ symref: 'refs/heads/main', sha: expected });
  });

  it('resolves a linked worktree branch through the common dir', async () => {
    const expected = git(worktree, ['rev-parse', 'HEAD']);
    ledger.reset();
    const head = await readHeadFs(worktree);
    expect(gitCount()).toBe(0);
    expect(head).toEqual({ symref: 'refs/heads/feature/x', sha: expected });
  });

  it('resolves through packed-refs after git pack-refs --all', async () => {
    const repo = join(root, 'packed');
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
    git(repo, ['pack-refs', '--all']);
    const expected = git(repo, ['rev-parse', 'HEAD']);
    ledger.reset();
    const head = await readHeadFs(repo);
    expect(gitCount()).toBe(0);
    expect(head).toEqual({ symref: 'refs/heads/main', sha: expected });
  });

  it('answers a detached HEAD with symref: null', async () => {
    const repo = join(root, 'detached');
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
    git(repo, ['checkout', '--quiet', '--detach']);
    const expected = git(repo, ['rev-parse', 'HEAD']);
    ledger.reset();
    const head = await readHeadFs(repo);
    expect(gitCount()).toBe(0);
    expect(head).toEqual({ symref: null, sha: expected });
  });

  it('answers sha: null for an unborn branch', async () => {
    const repo = join(root, 'unborn');
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    ledger.reset();
    expect(await readHeadFs(repo)).toEqual({ symref: 'refs/heads/main', sha: null });
    expect(gitCount()).toBe(0);
  });

  it('answers null for a HEAD containing garbage and for a directory with no .git', async () => {
    const repo = join(root, 'garbage');
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    writeFileSync(join(repo, '.git', 'HEAD'), 'garbage\n');
    ledger.reset();
    expect(await readHeadFs(repo)).toBeNull();
    expect(await readHeadFs(join(root, 'plain'))).toBeNull();
    expect(gitCount()).toBe(0);
  });
});

describe('resolveGitCommonDir', () => {
  it('keeps its answers: primary .git, the worktree common dir, else the path itself', async () => {
    ledger.reset();
    expect(await resolveGitCommonDir(primary)).toBe(join(primary, '.git'));
    expect(await resolveGitCommonDir(worktree)).toBe(resolve(primary, '.git'));
    expect(await resolveGitCommonDir(join(root, 'plain'))).toBe(join(root, 'plain'));
    expect(gitCount()).toBe(0);
  });
});
