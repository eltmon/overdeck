/**
 * PAN-7128 WI-16: pushIssueBranches, updateBranches and pushBranches refuse an
 * operator-push issue before any git runs. Real temp git repos with a bare
 * remote show nothing moved.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const policy = vi.hoisted(() => ({ refusal: 'push_policy is operator for PAN-1: only the operator pushes its branch or opens its pull request.' as string | null }));
vi.mock('../../projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects/push-policy.js')>()),
  operatorPushRefusal: () => policy.refusal,
}));

import { pushIssueBranches } from '../branch-push.js';
import { pushBranches, updateBranches } from '../../rebase-helper.js';
import type { MergeSet } from '../../merge-set.js';

let root: string;
let dir: string;
let remote: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=n', ...args], { cwd, encoding: 'utf8' }).trim();
}

const remoteBranches = () => execFileSync('git', ['--git-dir', remote, 'branch', '--list'], { encoding: 'utf8' }).trim();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'branch-push-policy-')));
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  remote = join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  dir = join(root, 'repo');
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'seed\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'seed');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', 'origin', 'main');
  git(dir, 'switch', '-q', '-c', 'feature/pan-1');
  writeFileSync(join(dir, 'work.txt'), 'work\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'work', '-m', 'Item: a');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('pushIssueBranches for an operator-push issue (PAN-7128)', () => {
  it('refuses every repository with the policy sentence and runs no git (ac1)', async () => {
    const run = vi.fn();
    const before = remoteBranches();
    const outcomes = await pushIssueBranches('PAN-1', [
      { repoKey: 'fe', dir, sourceRepoPath: dir, sourceBranch: 'feature/pan-1', targetBranch: 'main' },
      { repoKey: 'api', dir: join(root, 'api'), sourceRepoPath: join(root, 'api'), sourceBranch: 'feature/pan-1', targetBranch: 'main' },
    ], run as never);
    expect(outcomes).toEqual([
      { repoKey: 'fe', dir, branch: null, ok: false, message: policy.refusal },
      { repoKey: 'api', dir: join(root, 'api'), branch: null, ok: false, message: policy.refusal },
    ]);
    expect(run).not.toHaveBeenCalled();
    expect(remoteBranches()).toBe(before);
  });
});

describe('updateBranches and pushBranches for an operator-push issue (PAN-7128)', () => {
  it('blocks every repository with the refusal and leaves HEAD where it is (ac2)', async () => {
    const head = git(dir, 'rev-parse', 'HEAD');
    const mergeSet = {
      issueId: 'PAN-1', projectKey: 'p', projectPath: dir, workspaceType: 'monorepo', layout: 'single', status: 'draft',
      createdAt: 'x', updatedAt: 'x',
      repos: [{ repoKey: 'p', repoPath: dir, forge: 'github', sourceBranch: 'feature/pan-1', targetBranch: 'main', mergeOrder: 1, required: true }],
    } as unknown as MergeSet;
    for (const result of [await updateBranches(dir, mergeSet), await pushBranches(dir, mergeSet, [{ repoKey: 'p', outcome: 'updated', head }])]) {
      expect(result.success).toBe(false);
      expect(result.results).toEqual([{ repoKey: 'p', outcome: 'blocked', message: policy.refusal }]);
    }
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(remoteBranches()).not.toContain('feature/pan-1');
  });
});
