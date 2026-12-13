/**
 * PAN-5812 WI-3: readRepoState shares one HEAD/branch/status read per
 * repository for 5 s, dedups concurrent callers, and honors `notBefore`.
 *
 * The spawn ledger is installed in vi.hoisted, before the subject loads. Git
 * runs isolated from the session running the tests: the git-guard PATH
 * segments are dropped and the agent/conversation ids deleted. Only Date is
 * faked, so the TTL follows the fake clock while git's real I/O runs normally.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const saved = {
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  const ledger = (await import('../../../helpers/spawn-budget.js')).installSpawnLedger();
  return { saved, ledger };
});
const { ledger } = isolated;

import {
  __resetRepoStateForTests,
  parsePorcelainV2BranchStatus,
  readRepoHeadFast,
  readRepoState,
} from '../../../../src/lib/overdeck/conversation-change-repo-state.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'state', GIT_AUTHOR_EMAIL: 'state@example.test',
  GIT_COMMITTER_NAME: 'state', GIT_COMMITTER_EMAIL: 'state@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

let root: string;
let repo: string;
let detached: string;
let empty: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir: string, withCommit: boolean): void {
  git(root, ['init', '--quiet', '-b', 'main', dir]);
  if (!withCommit) return;
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '--quiet', '-m', 'first']);
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5812-repo-state-')));
  repo = join(root, 'repo');
  detached = join(root, 'detached');
  empty = join(root, 'empty');
  initRepo(repo, true);
  writeFileSync(join(repo, 'untracked.txt'), 'u\n');
  initRepo(detached, true);
  git(detached, ['checkout', '--quiet', '--detach', 'HEAD']);
  initRepo(empty, false);
});

afterAll(() => {
  ledger.restore();
  rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(isolated.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  __resetRepoStateForTests();
  ledger.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('readRepoState (PAN-5812)', () => {
  it('reads HEAD, branch and status, and shares one read for 5 s (ac1)', async () => {
    const first = await readRepoState(repo);
    vi.advanceTimersByTime(4_000);
    const second = await readRepoState(repo);

    expect(ledger.count({ programs: ['git'] })).toBe(1);
    expect(ledger.count()).toBe(1);
    expect(second).toEqual(first);
    expect(first.head).toBe(git(repo, ['rev-parse', 'HEAD']));
    expect(first.branch).toBe('main');
    expect(first.status).toContain('? untracked.txt');
  });

  it('reads again after the 5 s window', async () => {
    await readRepoState(repo);
    vi.advanceTimersByTime(5_001);
    await readRepoState(repo);
    expect(ledger.count()).toBe(2);
  });

  it('shares one in-flight read between five concurrent callers (ac2)', async () => {
    const states = await Promise.all(Array.from({ length: 5 }, () => readRepoState(repo)));
    expect(new Set(states.map((s) => s.head)).size).toBe(1);
    expect(ledger.count()).toBe(1);
  });

  it('reads again when notBefore is later than the stored read started (ac3)', async () => {
    await readRepoState(repo);
    const startedAt = Date.now();
    vi.advanceTimersByTime(1);

    await readRepoState(repo, { notBefore: startedAt });
    expect(ledger.count()).toBe(1);

    await readRepoState(repo, { notBefore: startedAt + 1 });
    expect(ledger.count()).toBe(2);
  });

  it('gives branch null on a detached HEAD and head "" in a repo with no commits (ac4)', async () => {
    const detachedState = await readRepoState(detached);
    expect(detachedState.branch).toBeNull();
    expect(detachedState.head).toMatch(/^[0-9a-f]{40}$/);

    const emptyState = await readRepoState(empty);
    expect(emptyState.head).toBe('');
  });
});

describe('readRepoState with one git status (PAN-6185)', () => {
  it('answers a detached HEAD with branch null and the full sha from 1 spawn', async () => {
    const state = await readRepoState(detached);
    expect(ledger.count({ programs: ['git'] })).toBe(1);
    expect(state.branch).toBeNull();
    expect(state.head).toBe(git(detached, ['rev-parse', 'HEAD']));
  });

  it('answers an unborn repository with head "" and branch null', async () => {
    const state = await readRepoState(empty);
    expect(state).toMatchObject({ head: '', branch: null });
  });

  it('keeps status entries unchanged, with no # header records', async () => {
    writeFileSync(join(repo, 'sp ace.txt'), 's\n');
    try {
      const state = await readRepoState(repo);
      const expected = git(repo, ['-c', 'core.quotePath=false', 'status', '--porcelain=v2', '-z', '--untracked-files=all']);
      expect(state.status).toBe(expected);
      expect(state.status).toContain('? sp ace.txt');
      expect(state.status).not.toContain('# branch.');
    } finally {
      rmSync(join(repo, 'sp ace.txt'));
    }
  });
});

describe('readRepoHeadFast (PAN-6185)', () => {
  it('reads HEAD from disk on a branch and in a linked worktree with 0 spawns', async () => {
    const worktree = join(root, 'wt');
    git(repo, ['worktree', 'add', '--quiet', '-b', 'feature/fast', worktree]);
    const expectedRepo = git(repo, ['rev-parse', 'HEAD']);
    const expectedWorktree = git(worktree, ['rev-parse', 'HEAD']);

    ledger.reset();
    expect(await readRepoHeadFast(repo)).toBe(expectedRepo);
    expect(await readRepoHeadFast(worktree)).toBe(expectedWorktree);
    expect(ledger.count({ programs: ['git'] })).toBe(0);
  });

  it('answers null for an unborn repository', async () => {
    expect(await readRepoHeadFast(empty)).toBeNull();
    expect(ledger.count({ programs: ['git'] })).toBe(0);
  });
});

describe('parsePorcelainV2BranchStatus ahead (PAN-6481)', () => {
  const oid = 'a'.repeat(40);
  const header = [`# branch.oid ${oid}`, '# branch.head main'];

  it('reads ahead from # branch.ab (ac1)', () => {
    const raw = [...header, '# branch.upstream origin/main', '# branch.ab +3 -1', '1 .M N... 100644 100644 100644 x y a.txt', ''].join('\0');
    expect(parsePorcelainV2BranchStatus(raw)).toEqual({
      head: oid,
      branch: 'main',
      status: '1 .M N... 100644 100644 100644 x y a.txt\0',
      ahead: 3,
    });
  });

  it('answers ahead null with no # branch.ab record (ac2)', () => {
    const raw = [...header, '? new.txt', ''].join('\0');
    expect(parsePorcelainV2BranchStatus(raw).ahead).toBeNull();
  });

  it('keeps head, branch and status for detached and unborn headers (ac3)', () => {
    expect(parsePorcelainV2BranchStatus([`# branch.oid ${oid}`, '# branch.head (detached)', ''].join('\0')))
      .toMatchObject({ head: oid, branch: null, status: '' });
    expect(parsePorcelainV2BranchStatus(['# branch.oid (initial)', '# branch.head main', ''].join('\0')))
      .toMatchObject({ head: '', branch: null, status: '', ahead: null });
  });
});
