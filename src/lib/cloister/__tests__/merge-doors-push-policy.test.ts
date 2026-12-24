/**
 * PAN-7128 WI-16: the merge-side doors never push an operator-push branch.
 * Real temp git repos and bare remotes; the push policy is mocked per test.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const policy = vi.hoisted(() => ({ operator: new Set<string>() }));
vi.mock('../../projects/push-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects/push-policy.js')>();
  const refusal = (issueId: string) => (policy.operator.has(issueId.toUpperCase()) ? `push_policy is operator for ${issueId.toUpperCase()}` : null);
  return {
    ...actual,
    operatorPushRefusal: refusal,
    issuePushPolicy: (issueId: string) => (refusal(issueId) ? 'operator' : 'agent'),
  };
});

import { rebaseFeatureBranch } from '../merge-rebase.js';
import { buildRealReconcileDeps } from '../merge-train-deps.js';
import { buildUatGenerationGitDeps } from '../uat-generation-deps.js';

const BRANCH = 'feature/pan-1';
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
let root: string;
let remote: string;
let work: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENTITY } }).trim();
}

function commit(cwd: string, file: string, message: string): string {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

const remoteTip = () => git(remote, 'rev-parse', `refs/heads/${BRANCH}`);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'merge-doors-policy-')));
  remote = join(root, 'remote.git');
  work = join(root, 'work');
  for (const [key, value] of Object.entries(IDENTITY)) vi.stubEnv(key, value);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, work);
  git(work, 'checkout', '-q', '-b', 'main');
  commit(work, 'base.txt', 'base');
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'checkout', '-q', '-b', BRANCH);
  commit(work, 'feature.txt', 'feature');
  git(work, 'push', '-q', 'origin', BRANCH);
  policy.operator = new Set(['PAN-1']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** main moves on by `count` commits from another clone. */
function advanceMain(count: number): void {
  const clone = join(root, 'main-clone');
  git(root, 'clone', '-q', '-b', 'main', remote, clone);
  for (let i = 0; i < count; i += 1) commit(clone, `main-${i}.txt`, `main ${i}`);
  git(clone, 'push', '-q', 'origin', 'main');
}

describe('rebaseFeatureBranch for an operator-push issue (PAN-7128)', () => {
  it('refuses and names the commits when the branch is 2 behind, leaving the remote branch alone (ac1)', async () => {
    advanceMain(2);
    const before = remoteTip();
    const head = git(work, 'rev-parse', 'HEAD');
    const exit = await Effect.runPromiseExit(rebaseFeatureBranch(work, BRANCH, 'main', 'PAN-1', { expectedHead: head }));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain(`${BRANCH} is 2 commit(s) behind origin/main. Rebase it and push it, then merge again.`);
    expect(remoteTip()).toBe(before);
    expect(git(work, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('answers success with the current head and pushes nothing when not behind (ac2)', async () => {
    const local = commit(work, 'cleanup.txt', 'cleanup');
    const before = remoteTip();
    const result = await Effect.runPromise(rebaseFeatureBranch(work, BRANCH, 'main', 'PAN-1', { expectedHead: local }));
    expect(result).toEqual({ success: true, skipped: true, newHead: local });
    expect(remoteTip()).toBe(before);
  });
});

describe('merge train and UAT batch for an operator-push issue (PAN-7128)', () => {
  it('throws the refusal from rebaseSibling before any git (ac3)', async () => {
    const gitDouble = vi.fn(async () => '');
    const deps = buildRealReconcileDeps({ git: gitDouble, workspacePathFor: () => work, gitEnvFor: async () => ({}), log: () => undefined });
    await expect(deps.rebaseSibling('PAN-1')).rejects.toThrow('push_policy is operator for PAN-1');
    expect(gitDouble).not.toHaveBeenCalled();
  });

  it('throws the refusal from the UAT push once an operator-push branch is merged in, and pushes nothing (ac3)', async () => {
    git(work, 'checkout', '-q', 'main');
    const deps = buildUatGenerationGitDeps(work);
    await deps.fetchMain();
    const worktree = join(work, 'workspaces', 'uat-pan-train-test-0001');
    await deps.createWorktree('uat/pan-train-test-0001', worktree);
    await expect(deps.mergeBranch(BRANCH)).resolves.toEqual({ ok: true });

    await expect(deps.push('uat/pan-train-test-0001')).rejects.toThrow('push_policy is operator for PAN-1');
    expect(git(remote, 'branch', '--list', 'uat/*')).toBe('');
  });
});
