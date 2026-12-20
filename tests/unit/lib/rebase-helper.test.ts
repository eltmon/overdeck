/**
 * What `pan done` pushes, and where it runs git. Git's answers are scripted; the rebase itself is tested with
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

import { rebaseAndPushRepos } from '../../../src/lib/rebase-helper.js';
import { mergeInPrivateWorktree, moveWorkspace, readHead } from '../../../src/lib/git/private-worktree.js';
import { HEAD_SHA, MERGED_SHA, PRIVATE_TREE, TARGET_SHA } from '../../helpers/fake-private-worktree.js';

const BRANCH = 'feature/min-882';
const REMOTE_SHA = 'd'.repeat(40);
const TARGET_CONTAINED = `git merge-base --is-ancestor ${TARGET_SHA} ${HEAD_SHA}`;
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

describe('rebaseAndPushRepos', () => {
  it('does not push when an up-to-date branch is already published', async () => {
    origin[BRANCH] = HEAD_SHA;
    answer({ [TARGET_CONTAINED]: '' });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result).toEqual({ success: true, results: [{ repoKey: 'api', outcome: 'already-current' }] });
    expect(pushes()).toEqual([]);
  });

  it.each([['before', HEAD_SHA], ['after', REMOTE_SHA]])('does not call a branch current when the agent committed meanwhile, %s a push', async (_when, remote) => {
    origin[BRANCH] = remote;
    answer({ [TARGET_CONTAINED]: '', [REMOTE_CONTAINED]: '', 'git push': '' });
    vi.mocked(readHead).mockResolvedValueOnce(HEAD_SHA).mockResolvedValueOnce('e'.repeat(40));

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.firstFailure).toMatchObject({ outcome: 'error', message: expect.stringContaining('new commit meanwhile') });
  });

  it('uses a plain push for an unpublished commit on an up-to-date branch', async () => {
    answer({ [TARGET_CONTAINED]: '', [REMOTE_CONTAINED]: '', 'git push': '' });

    expect((await rebaseAndPushRepos('/workspace', mergeSet, deps)).success).toBe(true);
    expect(pushes()).toEqual([`git push origin ${HEAD_SHA}:refs/heads/${BRANCH}`]);
  });

  it('uses a plain push for a branch origin does not have', async () => {
    origin[BRANCH] = new Error('no such ref');
    answer({ [TARGET_CONTAINED]: '', 'git push': '' });

    expect((await rebaseAndPushRepos('/workspace', mergeSet, deps)).success).toBe(true);
    expect(pushes()).toEqual([`git push origin ${HEAD_SHA}:refs/heads/${BRANCH}`]);
  });

  it('uses force-with-lease when an up-to-date branch rewrote published history', async () => {
    answer({ [TARGET_CONTAINED]: '', [REMOTE_CONTAINED]: notAncestor(), 'git push': '' });

    expect((await rebaseAndPushRepos('/workspace', mergeSet, deps)).success).toBe(true);
    expect(pushes()).toEqual([`git push --force-with-lease=refs/heads/${BRANCH}:${REMOTE_SHA} origin ${HEAD_SHA}:refs/heads/${BRANCH}`]);
  });

  it('does not force-push when the ancestry check itself fails', async () => {
    answer({ [TARGET_CONTAINED]: '', [REMOTE_CONTAINED]: Object.assign(new Error('repository unavailable'), { code: 128 }) });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.firstFailure).toEqual({
      repoKey: 'api', outcome: 'error', message: 'Failed to compare feature history: repository unavailable',
    });
    expect(pushes()).toEqual([]);
  });

  it('rebases in the private tree, moves the workspace to the result, then pushes it (PAN-6855)', async () => {
    answer({ [TARGET_CONTAINED]: notAncestor(), 'git rebase': '', 'git push': '' });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.results).toEqual([{ repoKey: 'api', outcome: 'rebased' }]);
    expect(moveWorkspace).toHaveBeenCalledWith(expect.objectContaining({ dir: '/workspace/api' }), HEAD_SHA, MERGED_SHA);
    expect(pushes()).toEqual([`git push --force-with-lease origin ${MERGED_SHA}:refs/heads/${BRANCH}`]);
    const rebase = execMock.mock.calls.find(([command]) => command === `git rebase ${TARGET_SHA}`);
    expect(rebase?.[1]).toMatchObject({ cwd: PRIVATE_TREE, env: { GIT_EDITOR: 'true', GIT_WORK_TREE: PRIVATE_TREE } });
  });

  it('pushes nothing when the workspace cannot move to the result', async () => {
    answer({ [TARGET_CONTAINED]: notAncestor(), 'git rebase': '' });
    vi.mocked(moveWorkspace).mockRejectedValueOnce(new Error('the workspace moved'));

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.firstFailure).toMatchObject({ outcome: 'error', message: 'Rebase failed: the workspace moved' });
    expect(pushes()).toEqual([]);
  });

  it('merges the target when the rebase conflicts outside the planning files', async () => {
    answer({
      [TARGET_CONTAINED]: notAncestor(), 'git rebase --abort': '', 'git rebase': new Error('conflict'),
      'git status --porcelain': 'UU src/index.ts\n', 'git push': '',
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(true);
    expect(mergeInPrivateWorktree).toHaveBeenCalledWith(expect.objectContaining({ dir: PRIVATE_TREE }), TARGET_SHA, {
      message: `Merge remote-tracking branch 'origin/main' into ${BRANCH}`,
    });
  });

  it('runs git only through the registered git dir or the private tree, never the workspace .git file (PAN-6692)', async () => {
    answer({
      [TARGET_CONTAINED]: notAncestor(), 'git rebase --continue': '', 'git rebase': new Error('conflict'),
      'git status --porcelain': 'UU .pan/continue.json\n', 'git checkout --theirs': '', 'git add ': '', 'git push': '',
    });

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(true);
    expect(resolveGitDir).toHaveBeenCalledWith('/workspace/api', '/projects/mind-your-now/api');
    for (const [command, options] of execMock.mock.calls) {
      const gitDir = options.cwd === PRIVATE_TREE ? '/private/git' : '/projects/mind-your-now/api/.git/worktrees/feature-min-882';
      expect(options.env, command).toMatchObject({ GIT_DIR: gitDir, GIT_WORK_TREE: options.cwd });
    }
    // Only reads of rebase state run in the workspace.
    const inWorkspace = execMock.mock.calls.filter(([, options]) => options.cwd !== PRIVATE_TREE).map(([command]) => command);
    expect(inWorkspace.every((command) => command.startsWith('git rev-parse '))).toBe(true);
  });

  it('refuses a repo whose git dir cannot be found from the registered checkout, and runs no git (PAN-6692)', async () => {
    resolveGitDir.mockRejectedValueOnce(new Error('/workspace/api is not a worktree of /projects/mind-your-now/api'));

    const result = await rebaseAndPushRepos('/workspace', mergeSet, deps);

    expect(result.success).toBe(false);
    expect(result.firstFailure).toMatchObject({ repoKey: 'api', outcome: 'error', message: expect.stringMatching(/is not a worktree of/) });
    expect(execMock).not.toHaveBeenCalled();
  });
});
