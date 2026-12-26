/**
 * What `pan done` pushes, and where it runs git. Git's answers are scripted; the merge itself is tested with
 * real git in `rebase-helper-state.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergeSet } from '../../../src/lib/merge-set.js';

const execMock = vi.hoisted(() => vi.fn());
const origin = vi.hoisted(() => ({}) as Record<string, string | Error>);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const kCustom = Symbol.for('nodejs.util.promisify.custom');
  const exec = () => { throw new Error('not expected'); };
  const execFile = () => { throw new Error('not expected'); };
  Object.assign(exec, { [kCustom]: execMock });
  Object.assign(execFile, { [kCustom]: (file: string, args: string[], options?: unknown) => execMock([file, ...args].join(' '), options) });
  return { ...actual, exec, execFile };
});

vi.mock('node:fs', async (importOriginal) => ({ ...await importOriginal<typeof import('node:fs')>(), existsSync: vi.fn(() => true) }));

vi.mock('../../../src/lib/git/trusted-git-env.js', () => ({
  trustedGitEnv: async (dir: string, sourceRepoPath: string, resolveGitDir: (dir: string, source: string) => Promise<string>) =>
    ({ GIT_DIR: await resolveGitDir(dir, sourceRepoPath), GIT_WORK_TREE: dir }),
}));
vi.mock('../../../src/lib/git/private-worktree.js', async () => (await import('../../helpers/fake-private-worktree.js')).fakePrivateWorktree(origin));

import { pushBranches, updateBranches, type RebaseResult } from '../../../src/lib/rebase-helper.js';
import { mergeInPrivateWorktree, moveWorkspace, readHead } from '../../../src/lib/git/private-worktree.js';
import { HEAD_SHA, MERGED_SHA, PRIVATE_TREE, TARGET_SHA } from '../../helpers/fake-private-worktree.js';

const BRANCH = 'feature/min-882';
const REMOTE_SHA = 'd'.repeat(40);
const REMOTE_CONTAINED = `git merge-base --is-ancestor ${REMOTE_SHA} ${HEAD_SHA}`;
const notAncestor = () => Object.assign(new Error('not an ancestor'), { code: 1 });

const mergeSet = {
  issueId: 'MIN-882',
  projectKey: 'mind-your-now',
  projectPath: '/projects/mind-your-now',
  workspaceType: 'polyrepo',
  repos: [{
    repoKey: 'api', repoPath: '/projects/mind-your-now/api', forge: 'gitlab', sourceBranch: BRANCH, targetBranch: 'main',
  }],
} as unknown as MergeSet;

/** PAN-6692: the git dir found from the registered checkout (real resolution: rebase-helper-state.test.ts). */
const resolveGitDir = vi.fn(async (_dir: string, _sourceRepoPath: string) => '/projects/mind-your-now/api/.git/worktrees/feature-min-882');
const deps = { resolveGitDir };

/** Answer git commands by prefix; any other command fails the test. */
function answer(answers: Record<string, string | Error>): void {
  execMock.mockImplementation(async (command: string) => {
    if (command.startsWith('git rev-parse --path-format=absolute --git-path')) return { stdout: '/no/such/rebase-state\n', stderr: '' };
    for (const [prefix, value] of Object.entries(answers)) {
      if (!command.startsWith(prefix)) continue;
      if (value instanceof Error) throw value;
      return { stdout: value, stderr: '' };
    }
    throw new Error(`unexpected command: ${command}`);
  });
}

const pushes = (): string[] => execMock.mock.calls.map(([command]) => command as string).filter((command) => command.startsWith('git push'));

beforeEach(() => {
  vi.clearAllMocks();
  for (const branch of Object.keys(origin)) delete origin[branch];
  origin[BRANCH] = REMOTE_SHA;
});

const updated: RebaseResult[] = [{ repoKey: 'api', outcome: 'already-current', dir: '/workspace/api', head: HEAD_SHA }];
const push = () => pushBranches('/workspace', mergeSet, updated, deps);

/** Every command ran through the registered git dir or the private tree; in the workspace, only reads. */
function expectTrustedGitOnly(): void {
  expect(resolveGitDir).toHaveBeenCalledWith('/workspace/api', '/projects/mind-your-now/api');
  for (const [command, options] of execMock.mock.calls) {
    const gitDir = options.cwd === PRIVATE_TREE ? '/private/git' : '/projects/mind-your-now/api/.git/worktrees/feature-min-882';
    expect(options.env, command).toMatchObject({ GIT_DIR: gitDir, GIT_WORK_TREE: options.cwd });
  }
  const inWorkspace = execMock.mock.calls.filter(([, options]) => options.cwd !== PRIVATE_TREE).map(([command]) => command);
  expect(inWorkspace.every((command) => command.startsWith('git rev-parse '))).toBe(true);
}

describe('pushBranches', () => {
  it('does not push when the branch is already published', async () => {
    origin[BRANCH] = HEAD_SHA;
    answer({});

    expect(await push()).toEqual({ success: true, results: updated });
    expect(pushes()).toEqual([]);
  });

  it('refuses, and pushes nothing, when the workspace is not at the updated commit', async () => {
    answer({});
    vi.mocked(readHead).mockResolvedValueOnce('e'.repeat(40));

    expect((await push()).firstFailure).toMatchObject({ outcome: 'error', message: expect.stringContaining('new commit meanwhile') });
    expect(pushes()).toEqual([]);
  });

  it('reports a commit the agent made during the push', async () => {
    answer({ [REMOTE_CONTAINED]: '', 'git push': '' });
    vi.mocked(readHead).mockResolvedValueOnce(HEAD_SHA).mockResolvedValueOnce('e'.repeat(40));

    expect((await push()).firstFailure).toMatchObject({ outcome: 'error', message: expect.stringContaining('new commit meanwhile') });
  });

  it('refuses a repository the update returned no commit for', async () => {
    const result = await pushBranches('/workspace', mergeSet, [], deps);

    expect(result.firstFailure).toMatchObject({ outcome: 'error', message: 'api was not updated, so it was not pushed' });
    expect(execMock).not.toHaveBeenCalled();
  });

  it('uses a plain push when origin is behind', async () => {
    answer({ [REMOTE_CONTAINED]: '', 'git push': '' });

    expect((await push()).results).toEqual([{ repoKey: 'api', outcome: 'pushed', dir: '/workspace/api', head: HEAD_SHA }]);
    expect(pushes()).toEqual([`git push origin ${HEAD_SHA}:refs/heads/${BRANCH}`]);
    expectTrustedGitOnly();
  });

  it('uses a plain push for a branch origin does not have', async () => {
    origin[BRANCH] = new Error('no such ref');
    answer({ 'git push': '' });

    expect((await push()).success).toBe(true);
    expect(pushes()).toEqual([`git push origin ${HEAD_SHA}:refs/heads/${BRANCH}`]);
  });

  it('uses force-with-lease when the branch rewrote published history', async () => {
    answer({ [REMOTE_CONTAINED]: notAncestor(), 'git push': '' });

    expect((await push()).success).toBe(true);
    expect(pushes()).toEqual([`git push --force-with-lease=refs/heads/${BRANCH}:${REMOTE_SHA} origin ${HEAD_SHA}:refs/heads/${BRANCH}`]);
  });

  it('does not force-push when the ancestry check itself fails', async () => {
    answer({ [REMOTE_CONTAINED]: Object.assign(new Error('repository unavailable'), { code: 128 }) });

    expect((await push()).firstFailure).toEqual({
      repoKey: 'api', outcome: 'error', dir: '/workspace/api', message: 'Failed to compare feature history: repository unavailable',
    });
    expect(pushes()).toEqual([]);
  });
});

describe('updateBranches', () => {
  it('returns the head of a branch that contains the target', async () => {
    answer({});
    vi.mocked(mergeInPrivateWorktree).mockResolvedValueOnce({ kind: 'up-to-date' });

    expect(await updateBranches('/workspace', mergeSet, deps)).toEqual({ success: true, results: updated });
    expect(moveWorkspace).not.toHaveBeenCalled();
  });

  it.each([
    ['src/index.ts\0docs/bun.lock.md\0', false],
    ['src/index.ts\0apps/web/bun.lock\0', true],
  ])('merges in the private tree, moves the workspace and pushes nothing (changed: %j)', async (changed, lockfileChanged) => {
    answer({ 'git diff --name-only': changed });

    const result = await updateBranches('/workspace', mergeSet, deps);

    expect(result.results).toEqual([{ repoKey: 'api', outcome: 'updated', dir: '/workspace/api', head: MERGED_SHA, lockfileChanged }]);
    expect(mergeInPrivateWorktree).toHaveBeenCalledWith(expect.objectContaining({ dir: PRIVATE_TREE }), TARGET_SHA, {
      message: `Merge remote-tracking branch 'origin/main' into ${BRANCH}`,
    });
    expect(moveWorkspace).toHaveBeenCalledWith(expect.objectContaining({ dir: '/workspace/api' }), HEAD_SHA, MERGED_SHA);
    expect(pushes()).toEqual([]);
  });

  it('reports a workspace that cannot move to the result', async () => {
    answer({ 'git diff --name-only': '' });
    vi.mocked(moveWorkspace).mockRejectedValueOnce(new Error('the workspace moved'));

    expect((await updateBranches('/workspace', mergeSet, deps)).firstFailure)
      .toMatchObject({ outcome: 'error', message: 'Update failed: the workspace moved' });
  });

  it('resolves planning files in the private tree, never through the workspace .git file (PAN-6692)', async () => {
    answer({
      'git ls-files --unmerged': '100644 abc 2\t.pan/continue.json\0', 'git checkout --ours': '', 'git add ': '',
      'git commit': '', 'git diff --name-only': '',
    });
    vi.mocked(mergeInPrivateWorktree).mockResolvedValueOnce({ kind: 'failed', files: ['.pan/continue.json'], stdout: '', stderr: '' });

    expect((await updateBranches('/workspace', mergeSet, deps)).success).toBe(true);
    expectTrustedGitOnly();
  });

  it('refuses a repo whose git dir cannot be found from the registered checkout, and runs no git (PAN-6692)', async () => {
    resolveGitDir.mockRejectedValueOnce(new Error('/workspace/api is not a worktree of /projects/mind-your-now/api'));

    const result = await updateBranches('/workspace', mergeSet, deps);

    expect(result.success).toBe(false);
    expect(result.firstFailure).toMatchObject({ repoKey: 'api', outcome: 'error', message: expect.stringMatching(/is not a worktree of/) });
    expect(execMock).not.toHaveBeenCalled();
  });
});
