/**
 * Git info enricher (PAN-1523, PAN-6185) on real temp repositories.
 *
 * Healthy checkouts (primary, linked worktree, detached HEAD) are read from
 * disk with no git process; an unborn or unreadable HEAD falls back to one
 * `git rev-parse`, and concurrent cold reads share it. The cache follows the
 * HEAD mtime.
 *
 * The spawn ledger is installed in vi.hoisted, before the subject loads, and
 * reset right before each call under test (fixture git calls count too).
 * Fixture git runs isolated from the session running the tests: the git-guard
 * PATH segments are dropped and the agent/conversation ids deleted.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const saved = {
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  const ledger = (await import('../../../../../tests/helpers/spawn-budget.js')).installSpawnLedger();
  return { saved, ledger };
});
const { ledger } = isolated;

import {
  _resetGitInfoCacheForTests,
  resolveAgentGitInfo,
  resolveConversationGitInfo,
} from '../git-info.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'info', GIT_AUTHOR_EMAIL: 'info@example.test',
  GIT_COMMITTER_NAME: 'info', GIT_COMMITTER_EMAIL: 'info@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const gitSpawns = () => ledger.count({ programs: ['git'] });

let root: string;
let primary: string;
let worktree: string;
let plain: string;

function newRepo(name: string, withCommit = true): string {
  const dir = join(root, name);
  git(root, ['init', '--quiet', '-b', 'main', dir]);
  if (withCommit) git(dir, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
  return dir;
}

/** Moves HEAD's mtime forward, so the cache notices the change on file systems with coarse mtimes. */
function touchHead(gitDir: string): void {
  const later = new Date(Date.now() + 10_000);
  utimesSync(join(gitDir, 'HEAD'), later, later);
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6185-git-info-')));
  primary = newRepo('primary');
  worktree = join(root, 'wt');
  git(primary, ['worktree', 'add', '--quiet', '-b', 'feature/pan-1234', worktree]);
  plain = join(root, 'plain');
  mkdirSync(plain);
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

beforeEach(() => {
  _resetGitInfoCacheForTests();
  ledger.reset();
});

describe('resolveConversationGitInfo', () => {
  it('returns null branch when the path has no .git, with no git spawn', async () => {
    expect(await resolveConversationGitInfo(plain)).toEqual({ branch: null, isWorktree: false });
    expect(gitSpawns()).toBe(0);
  });

  it('reads a primary checkout from disk', async () => {
    expect(await resolveConversationGitInfo(primary)).toEqual({ branch: 'main', isWorktree: false });
    expect(gitSpawns()).toBe(0);
  });

  it('reads a linked worktree from disk', async () => {
    expect(await resolveConversationGitInfo(worktree)).toEqual({ branch: 'feature/pan-1234', isWorktree: true });
    expect(gitSpawns()).toBe(0);
  });

  it('reads a detached HEAD from disk as branch HEAD', async () => {
    const repo = newRepo('detached');
    git(repo, ['checkout', '--quiet', '--detach']);
    ledger.reset();
    expect(await resolveConversationGitInfo(repo)).toEqual({ branch: 'HEAD', isWorktree: false });
    expect(gitSpawns()).toBe(0);
  });

  it('falls back to one git process for an unborn repository, then serves the cache', async () => {
    const repo = newRepo('unborn', false);
    ledger.reset();
    expect((await resolveConversationGitInfo(repo)).branch).toBeNull();
    expect(gitSpawns()).toBe(1);
    expect((await resolveConversationGitInfo(repo)).branch).toBeNull();
    expect(gitSpawns()).toBe(1);
  });

  it('shares one fallback read between two concurrent cold calls', async () => {
    const repo = newRepo('unborn-concurrent', false);
    ledger.reset();
    const [a, b] = await Promise.all([resolveConversationGitInfo(repo), resolveConversationGitInfo(repo)]);
    expect(a).toEqual(b);
    expect(gitSpawns()).toBe(1);
  });

  it('falls back to one git process for a garbage HEAD and answers branch null', async () => {
    const repo = newRepo('garbage');
    writeFileSync(join(repo, '.git', 'HEAD'), 'garbage\n');
    ledger.reset();
    expect(await resolveConversationGitInfo(repo)).toEqual({ branch: null, isWorktree: false });
    expect(gitSpawns()).toBe(1);
  });

  it('refreshes when HEAD changes (git checkout -b under a live conversation)', async () => {
    const repo = newRepo('switch');
    expect((await resolveConversationGitInfo(repo)).branch).toBe('main');
    git(repo, ['checkout', '--quiet', '-b', 'other']);
    touchHead(join(repo, '.git'));
    expect((await resolveConversationGitInfo(repo)).branch).toBe('other');
  });
});

describe('resolveAgentGitInfo', () => {
  it('flags workspaceMissing when the workspace has no .git', async () => {
    expect(await resolveAgentGitInfo(plain, 'feature/pan-1')).toEqual({
      actualBranch: null,
      branchDrifted: false,
      workspaceMissing: true,
    });
    expect(gitSpawns()).toBe(0);
  });

  it('reports no drift when the worktree is on the expected branch', async () => {
    expect(await resolveAgentGitInfo(worktree, 'feature/pan-1234')).toEqual({
      actualBranch: 'feature/pan-1234',
      branchDrifted: false,
      workspaceMissing: false,
    });
    expect(gitSpawns()).toBe(0);
  });

  it('reports drift when the actual branch differs from the expected one', async () => {
    expect(await resolveAgentGitInfo(primary, 'feature/pan-1234')).toEqual({
      actualBranch: 'main',
      branchDrifted: true,
      workspaceMissing: false,
    });
  });

  it('flags workspaceMissing when HEAD exists but git cannot read it (corrupt worktree)', async () => {
    const repo = newRepo('corrupt');
    writeFileSync(join(repo, '.git', 'HEAD'), 'garbage\n');
    ledger.reset();
    expect(await resolveAgentGitInfo(repo, 'feature/pan-1')).toEqual({
      actualBranch: null,
      branchDrifted: false,
      workspaceMissing: true,
    });
    expect(gitSpawns()).toBe(1);
  });
});
