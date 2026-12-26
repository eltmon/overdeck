/**
 * PAN-7128 WI-14: verification never merges the target into an operator-push
 * workspace (a merge commit would differ from the PR head), and the review
 * door answers 409 awaiting-push while the operator has not pushed. Real temp
 * git repos for the sync.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const policy = vi.hoisted(() => ({ value: 'operator' as 'agent' | 'operator' }));
vi.mock('../../../../src/lib/projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects/push-policy.js')>()),
  issuePushPolicy: () => policy.value,
}));
vi.mock('../../../../src/lib/git/trusted-git-env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/git/trusted-git-env.js')>()),
  workspaceRootGitEnv: async () => ({ ...process.env }),
}));

import { syncRootsToTargetBranch } from '../../../../src/lib/cloister/verification-member.js';
import { guardedReviewResponse } from '../../../../src/dashboard/server/routes/workspaces/review-guarded-response.js';

let root: string;
let workspace: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

const rootOf = () => ({ repoKey: 'app', dir: workspace, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false, layout: 'single' as const });
const sync = () => syncRootsToTargetBranch('PAN-1', workspace, [rootOf()], [], null, false, 'test');

/** Adds `count` commits to origin's main through a second clone, in one fast-import. */
function advanceMain(count: number, file = 'main.txt'): void {
  const clone = join(root, 'main-clone');
  git(root, 'clone', '-q', join(root, 'origin.git'), clone);
  const parent = git(clone, 'rev-parse', 'HEAD');
  let stream = '';
  for (let i = 1; i <= count; i += 1) {
    const content = `main ${i}\n`;
    stream += `commit refs/heads/main\nmark :${i}\ncommitter T <t@t> ${1_700_000_000 + i} +0000\ndata 7\nmain ${String(i % 10)}\n`;
    stream += i === 1 ? `from ${parent}\n` : `from :${i - 1}\n`;
    stream += `M 100644 inline ${file}\ndata ${Buffer.byteLength(content)}\n${content}\n`;
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: clone, input: stream });
  git(clone, 'push', '-q', 'origin', 'main');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'review-operator-push-')));
  workspace = join(root, 'workspace');
  writeFileSync(join(root, 'empty-gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) vi.stubEnv(key, 'Overdeck Test');
  for (const key of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(key, 'test@overdeck.local');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  mkdirSync(workspace, { recursive: true });
  git(workspace, 'init', '-q', '-b', 'main');
  git(workspace, 'remote', 'add', 'origin', join(root, 'origin.git'));
  writeFileSync(join(workspace, 'README.md'), 'init\n');
  git(workspace, 'add', '-A');
  git(workspace, 'commit', '-q', '-m', 'init');
  git(workspace, 'push', '-q', 'origin', 'main');
  git(workspace, 'switch', '-q', '-c', 'feature/pan-1');
  writeFileSync(join(workspace, 'feature.txt'), 'feature\n');
  git(workspace, 'add', '-A');
  git(workspace, 'commit', '-q', '-m', 'feat: the change');
  policy.value = 'operator';
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('syncRootsToTargetBranch for an operator-push issue (PAN-7128)', () => {
  it('leaves HEAD where it is when the target is 500 commits ahead and merges cleanly (ac4)', async () => {
    advanceMain(500);
    const head = git(workspace, 'rev-parse', 'HEAD');
    const { syncResults } = await sync();
    expect(syncResults).toEqual([expect.objectContaining({ success: true, commitsBehind: 500 })]);
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('fails with the rebase instruction instead of merging on a conflict', async () => {
    advanceMain(1, 'feature.txt');
    const head = git(workspace, 'rev-parse', 'HEAD');
    const { syncResults } = await sync();
    expect(syncResults).toEqual([expect.objectContaining({
      success: false,
      errorOutput: 'origin/main could not be shown to merge cleanly into the pushed branch (a conflict, or a git error checking it), and push_policy is operator: rebase it and push again.',
    })]);
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
  });
});

describe('guardedReviewResponse awaiting-push (PAN-7128)', () => {
  it('answers 409 with code awaiting-push', () => {
    const response = guardedReviewResponse('PAN-1', { kind: 'awaiting-push', error: 'Waiting for your push.' });
    expect(response.status).toBe(409);
  });
});
