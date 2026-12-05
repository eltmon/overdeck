/**
 * PAN-5754: `pan done` runs outside the agent's sandbox, so its rebase helper continues only the
 * rebase it started itself. Real git, in a temp origin and clone.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MergeSet } from '../../../src/lib/merge-set.js';
import { rebaseAndPushRepos } from '../../../src/lib/rebase-helper.js';

const GIT_ENV_KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;

let root: string;
let clone: string;
let saved: Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-q', '--no-verify', '-m', message);
}

beforeEach(() => {
  saved = Object.fromEntries(GIT_ENV_KEYS.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-rebase-')));
  const origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = join(root, 'seed');
  git(root, 'clone', '-q', origin, seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  commitFile(seed, '.pan/state.json', 'base\n', 'base');
  git(seed, 'push', '-q', 'origin', 'main');

  clone = join(root, 'clone');
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'checkout', '-q', '-b', 'feature/pan-1');
  commitFile(clone, '.pan/state.json', 'feature\n', 'feature change');
  git(clone, 'push', '-q', 'origin', 'feature/pan-1');

  // main moves on with a conflicting change to the same planning file.
  commitFile(seed, '.pan/state.json', 'main\n', 'main change');
  git(seed, 'push', '-q', 'origin', 'main');
});

afterEach(() => {
  for (const key of GIT_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

const mergeSet = (): MergeSet => ({
  issueId: 'PAN-1',
  projectKey: 'p',
  projectPath: root,
  workspaceType: 'monorepo',
  status: 'ready',
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  repos: [{
    repoKey: 'p', repoPath: root, forge: 'github', sourceBranch: 'feature/pan-1', targetBranch: 'main',
    reviewStatus: 'passed', testStatus: 'passed', rebaseStatus: 'pending', verificationStatus: 'pending',
    mergeStatus: 'ready', mergeOrder: 0, required: true,
  }],
} as unknown as MergeSet);

describe('pan done rebase state (PAN-5754)', () => {
  it('resolves a planning-file conflict in the rebase it starts itself', async () => {
    const result = await rebaseAndPushRepos(clone, mergeSet());
    expect(result.success).toBe(true);
    expect(result.results[0]?.outcome).toBe('rebased');
    expect(git(clone, 'status', '--porcelain')).toBe('');
  });

  it('refuses to continue a rebase that was already in progress, and runs none of its steps', async () => {
    git(clone, 'fetch', '-q', 'origin', 'main');
    expect(() => git(clone, 'rebase', 'origin/main')).toThrow();
    const todo = join(git(clone, 'rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge'), 'git-rebase-todo');
    const marker = join(root, 'step-ran');
    appendFileSync(todo, `exec touch '${marker}'\n`);

    const result = await rebaseAndPushRepos(clone, mergeSet());
    expect(result.success).toBe(false);
    expect(result.firstFailure?.message).toMatch(/already in progress/);
    expect(existsSync(marker)).toBe(false);
    // Nothing was pushed from the half-finished rebase.
    expect(git(clone, 'rev-parse', 'origin/feature/pan-1')).toBe(git(clone, 'rev-parse', 'feature/pan-1'));
  });
});
