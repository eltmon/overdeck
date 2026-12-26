/** PAN-5972: the worktree list is asked again only after a worktree changed. Real git. */
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { gitWorktreeList, resetWorktreeListForTests, WORKTREE_LIST_MAX_AGE_MS } from '../worktree-list.js';

let root: string;
let repo: string;
let ahead: number;
let starts: number;
const realNow = Date.now;
const count = (): void => { starts += 1; };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** The list, and how many processes it took. */
async function list(): Promise<{ stdout: string; starts: number }> {
  starts = 0;
  subscribe('child_process', count);
  try {
    return { stdout: await gitWorktreeList(repo), starts };
  } finally {
    unsubscribe('child_process', count);
  }
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  ahead = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
  resetWorktreeListForTests();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5972-wt-')));
  repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/pan-1', join(root, 'one'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each<[string, () => void]>([
  ['a new worktree', () => git(repo, 'worktree', 'add', '-q', '-b', 'feature/pan-2', join(root, 'two'))],
  ['a removed worktree', () => git(repo, 'worktree', 'remove', join(root, 'one'))],
  ['a detached worktree', () => git(join(root, 'one'), 'switch', '-q', '--detach')],
  ['another branch in the checkout itself', () => git(repo, 'switch', '-q', '-c', 'other')],
])('keeps the list, and asks again after %s', async (_name, change) => {
  await list();
  expect((await list()).starts).toBe(0);
  change();
  const after = await list();
  expect(after.starts).toBe(1);
  expect(after.stdout).toBe(git(repo, 'worktree', 'list', '--porcelain'));
});

it('sees a deleted folder within a minute', async () => {
  await list();
  rmSync(join(root, 'one'), { recursive: true });
  ahead += WORKTREE_LIST_MAX_AGE_MS;
  expect((await list()).stdout).toContain('prunable');
});
