import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  deleteLocalBranch: vi.fn(async (..._args: unknown[]) => 'deleted' as const),
  verifyBranchMergedImpl: vi.fn(),
  killSession: vi.fn(() => Effect.void),
  listSessionNames: vi.fn(() => Effect.succeed([])),
  teardownWorkspaceDockerByName: vi.fn(() =>
    Promise.resolve({ networkRemoved: true, steps: ['Stopped Docker stack'] }),
  ),
  agentsDir: '',
  reapWorkerWorktrees: vi.fn(async () => [] as string[]),
  getWorkspaceForIssue: vi.fn((): { id: string; name: string; path: string } | null => null),
  archiveWorkspace: vi.fn(async () => {}),
  removeWorkspaceDirectory: vi.fn(async (_path: string) => {}),
  checkWorkspaceUncommittedWork: vi.fn(async (): Promise<{ clean: true; checked: string[] } | { clean: false; reason: string }> => ({ clean: true, checked: [] })),
  isAdoptedBranch: vi.fn((_issueId: string, _branch: string) => false),
  keepFolderRecords: vi.fn(async (_issueId: string, _folder: string) => {}),
  feed: vi.fn(async (_entry: { message: string }) => 'appended'),
}));

// PAN-7991: the copy itself is covered in kept-records.test.ts and tests/integration/workspace-removal.test.ts.
vi.mock('../../workspaces/kept-records.js', () => ({ keepFolderRecords: mocks.keepFolderRecords }));
vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntryOncePortable: mocks.feed,
}));

// PAN-7991: whether the reaper may delete feature branches; most cases here are about the deletion.
const closeOut = vi.hoisted(() => ({ delete_feature_branch: true }));
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  loadCloisterConfigSync: () => ({ close_out: closeOut }),
}));

// PAN-7128: ordinary issues unless a test marks one operator-push.
const pushPolicy = vi.hoisted(() => ({ refusal: null as string | null }));
// PAN-7304: the reaper asks the tracker once more right before it deletes.
vi.mock('../issue-closed.js', () => ({ confirmClosedForRemoval: vi.fn(async () => null) }));

vi.mock('../../projects/push-policy.js', () => ({
  operatorPushRefusal: () => pushPolicy.refusal,
  issuePushPolicy: () => (pushPolicy.refusal ? 'operator' : 'agent'),
}));

vi.mock('../../workspace-manager/issue-members.js', () => ({
  isAdoptedBranch: mocks.isAdoptedBranch,
}));

// PAN-6734: the local branch goes through deleteLocalBranch, never `git branch -D`.
vi.mock('../../git/branch-delete.js', () => ({
  deleteLocalBranch: mocks.deleteLocalBranch,
}));

vi.mock('../../workspaces/uncommitted-work.js', () => ({
  checkWorkspaceUncommittedWork: mocks.checkWorkspaceUncommittedWork,
}));

vi.mock('../../workspace-manager/remove-directory.js', () => ({
  removeWorkspaceDirectory: mocks.removeWorkspaceDirectory,
}));

vi.mock('../../workspaces/resolver.js', () => ({
  getWorkspaceForIssue: mocks.getWorkspaceForIssue,
}));

vi.mock('../../workspaces/writer.js', () => ({
  archiveWorkspace: mocks.archiveWorkspace,
}));

vi.mock('../../workspaces/worker-worktrees.js', () => ({
  reapWorkerWorktrees: mocks.reapWorkerWorktrees,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    exec: mocks.exec,
  };
});

vi.mock('../../lifecycle/verify-merged.js', () => ({
  verifyBranchMergedImpl: mocks.verifyBranchMergedImpl,
}));

const BRANCH_ABSENT = 'Feature branch is absent; positive merge evidence is required';
/** The close-out verifier's answers (`StepResult`) the reaper acts on. */
const VERDICT = {
  merged: { step: 'close-out:verify-merged', success: true, skipped: false, details: ['All commits merged to main'] },
  unmerged: { step: 'close-out:verify-merged', success: false, skipped: false, error: '1 unmerged commit(s) on feature/pan-2054' },
  'no-branch': { step: 'close-out:verify-merged', success: false, skipped: false, error: BRANCH_ABSENT },
  skipped: { step: 'close-out:verify-merged', success: true, skipped: true, details: ['Issue already closed on GitHub; 1 unmerged commit(s) remain'] },
};

vi.mock('../../tmux.js', () => ({
  killSession: mocks.killSession,
  listSessionNames: mocks.listSessionNames,
}));

vi.mock('../../workspace-manager/docker.js', () => ({
  teardownWorkspaceDockerByName: mocks.teardownWorkspaceDockerByName,
}));

vi.mock('../../paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../paths.js')>()),
  get AGENTS_DIR() {
    return mocks.agentsDir;
  },
}));

import { confirmClosedForRemoval } from '../issue-closed.js';
import { reapIssueResidue } from '../reap-issue-residue.js';

describe('reapIssueResidue', () => {
  let root: string;
  let projectPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-reap-residue-'));
    projectPath = join(root, 'project');
    mocks.agentsDir = join(root, 'agents');
    mkdirSync(projectPath, { recursive: true });
    mkdirSync(mocks.agentsDir, { recursive: true });
    vi.clearAllMocks();
    mocks.listSessionNames.mockReturnValue(Effect.succeed([]));
    mocks.getWorkspaceForIssue.mockReturnValue(null);
    mocks.removeWorkspaceDirectory.mockImplementation(async (path: string) => {
      rmSync(path, { recursive: true, force: true });
    });
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['merged']);
    mocks.checkWorkspaceUncommittedWork.mockResolvedValue({ clean: true, checked: [] });
    mocks.isAdoptedBranch.mockReturnValue(false);
    mocks.teardownWorkspaceDockerByName.mockResolvedValue({
      networkRemoved: true,
      steps: ['Stopped Docker stack'],
    });
    mocks.exec.mockImplementation((command: string, opts: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      const cb = typeof opts === 'function' ? opts : callback;
      if (command.startsWith('git worktree remove')) {
        rmSync(join(projectPath, 'workspaces', 'feature-pan-2054'), { recursive: true, force: true });
      }
      cb?.(null, { stdout: '', stderr: '' });
      return { on: vi.fn() };
    });
  });

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** `git worktree remove` fails and leaves the directory, as root-owned files do. */
  function failGitWorktreeRemove(): void {
    mocks.exec.mockImplementation((command: string, opts: unknown, callback?: (error: Error | null, result?: { stdout: string; stderr: string }) => void) => {
      const cb = typeof opts === 'function' ? opts : callback;
      if (command.startsWith('git worktree remove')) cb?.(new Error('Permission denied'));
      else cb?.(null, { stdout: '', stderr: '' });
      return { on: vi.fn() };
    });
  }

  it.each([['the tracker says that PAN-2054 is open'], ['the tracker gave no clear answer about PAN-2054: HTTP 502']])('keeps folder, branch and the running Docker stack when, right before the removal, %s (PAN-7527)', async (why) => {
    const workspace = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspace, { recursive: true });
    vi.mocked(confirmClosedForRemoval).mockResolvedValueOnce(why);
    await reapIssueResidue(projectPath, 'PAN-2054');
    expect(mocks.teardownWorkspaceDockerByName).not.toHaveBeenCalled();
    expect(mocks.removeWorkspaceDirectory).not.toHaveBeenCalled();
    expect(existsSync(workspace)).toBe(true);
  });

  it('removes merged workspace, branches, sessions, and agent state', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    const agentDir = join(mocks.agentsDir, 'agent-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mocks.listSessionNames.mockReturnValue(Effect.succeed([
      'agent-pan-2054',
      'test-pan-2054',
      'merge-pan-2054',
      'review-pan-2054-123-correctness',
      'agent-pan-9999',
    ]));

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(actions.length).toBeGreaterThan(0);
    expect(existsSync(workspacePath)).toBe(false);
    expect(existsSync(agentDir)).toBe(true);
    expect(mocks.deleteLocalBranch).toHaveBeenCalledWith(projectPath, 'feature/pan-2054', { force: true });
    expect(actions).toContain('deleted local branch feature/pan-2054');
    expect(mocks.exec.mock.calls.some((call) => String(call[0]) === 'git push origin --delete "feature/pan-2054"')).toBe(true);
    expect(mocks.killSession).toHaveBeenCalledTimes(4);
  });

  it('keeps the branch, locally and on origin, without close_out.delete_feature_branch (PAN-7991)', async () => {
    const workspace = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspace, { recursive: true });
    closeOut.delete_feature_branch = false;
    try {
      await reapIssueResidue(projectPath, 'PAN-2054');
    } finally {
      closeOut.delete_feature_branch = true;
    }
    expect(existsSync(workspace)).toBe(false);
    expect(mocks.reapWorkerWorktrees).toHaveBeenCalledOnce();
    expect(mocks.deleteLocalBranch).not.toHaveBeenCalled();
    expect(mocks.exec.mock.calls.some((call) => String(call[0]).startsWith('git push origin --delete'))).toBe(false);
  });

  it('keeps an adopted PR\'s branch, locally and on origin (PAN-6983)', async () => {
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-2054'), { recursive: true });
    mocks.isAdoptedBranch.mockReturnValue(true);

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.isAdoptedBranch).toHaveBeenCalledWith('PAN-2054', 'feature/pan-2054');
    expect(actions).toContain('kept adopted branch feature/pan-2054');
    expect(mocks.deleteLocalBranch).not.toHaveBeenCalled();
    expect(mocks.exec.mock.calls.some((call) => String(call[0]).startsWith('git push origin --delete'))).toBe(false);
  });

  it('deletes the local branch and keeps the remote one for an operator-push issue (PAN-7128 ac4)', async () => {
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-2054'), { recursive: true });
    pushPolicy.refusal = 'push_policy is operator for PAN-2054';
    try {
      const actions = await reapIssueResidue(projectPath, 'PAN-2054');

      expect(mocks.deleteLocalBranch).toHaveBeenCalledWith(projectPath, 'feature/pan-2054', { force: true });
      expect(actions).toContain('kept remote branch feature/pan-2054 (push_policy is operator)');
      expect(mocks.exec.mock.calls.some((call) => String(call[0]).startsWith('git push origin --delete'))).toBe(false);
    } finally {
      pushPolicy.refusal = null;
    }
  });

  it('preserves agent JSONL transcripts while reaping runtime residue', async () => {
    const agentDir = join(mocks.agentsDir, 'agent-pan-2054');
    const transcriptPath = join(agentDir, 'codex-home', 'sessions', 'rollout.jsonl');
    mkdirSync(join(agentDir, 'codex-home', 'sessions'), { recursive: true });
    writeFileSync(transcriptPath, '{"event":"kept"}\n');
    writeFileSync(join(agentDir, 'state.json'), '{}');

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(existsSync(transcriptPath)).toBe(true);
    expect(existsSync(join(agentDir, 'state.json'))).toBe(true);
    expect(actions).toContain('pruned agent state agent-pan-2054 (0 regenerable entries removed)');
  });

  it('skips disk cleanup when the feature branch is unmerged', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    const agentDir = join(mocks.agentsDir, 'agent-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(actions.some((action) => action.includes('skipped disk reap') && action.includes('merge not proven'))).toBe(true);
    expect(existsSync(workspacePath)).toBe(true);
    expect(existsSync(agentDir)).toBe(true);
    expect(mocks.deleteLocalBranch).not.toHaveBeenCalled();
  });

  it('is idempotent when residue is already gone', async () => {
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['merged']);
    mocks.exec.mockImplementation((_command: string, opts: unknown, callback?: (error: Error | null) => void) => {
      const cb = typeof opts === 'function' ? opts : callback;
      cb?.(new Error('missing'));
      return { on: vi.fn() };
    });

    const first = await reapIssueResidue(projectPath, 'PAN-2054');
    const second = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(first).toEqual(second);
    expect(first).toContain('removed Docker stack for feature-pan-2054');
  });

  it('checks the merge first and wipes the caches of a merged issue (PAN-5959, PAN-7308)', async () => {
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['merged']);

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.verifyBranchMergedImpl).toHaveBeenCalledWith({ issueId: 'PAN-2054', projectPath }, { requireBranchCovered: true });
    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: 'caches' });
    expect(mocks.verifyBranchMergedImpl.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.teardownWorkspaceDockerByName.mock.invocationCallOrder[0]);
    expect(actions.some((action) => action.includes('removed Docker stack for feature-pan-2054'))).toBe(true);
  });

  it('copies the records before the folder goes, and keeps the folder when that fails (PAN-7991)', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mocks.keepFolderRecords.mockRejectedValueOnce(new Error('.tmp/ holds more than 200 MB'));

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(existsSync(workspacePath)).toBe(true);
    expect(actions.at(-1)).toBe(`kept workspace ${workspacePath} — its records could not be copied: .tmp/ holds more than 200 MB`);
    expect(mocks.feed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('.tmp/ holds more than 200 MB') }));
    expect(mocks.reapWorkerWorktrees).not.toHaveBeenCalled();
    expect(mocks.deleteLocalBranch).not.toHaveBeenCalled();

    let folderAtCopy = false;
    mocks.keepFolderRecords.mockImplementationOnce(async (_issueId, folder) => { folderAtCopy = existsSync(folder); });
    await reapIssueResidue(projectPath, 'PAN-2054');
    expect(folderAtCopy).toBe(true);
    expect(existsSync(workspacePath)).toBe(false);
  });

  it('keeps the volumes when the branch is absent even with the folder gone (PAN-5959)', async () => {
    // A failed `git ls-remote` reads as an absent branch, so absence is no proof.
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['no-branch']);

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: false });
    expect(mocks.exec.mock.calls.some((call) => String(call[0]).startsWith('git push origin --delete'))).toBe(false);
    expect(actions.some((action) => action.includes('merge not proven'))).toBe(true);
  });

  it('keeps the volumes and the folder when the branch is absent but the folder is still there (PAN-5959)', async () => {
    // A polyrepo root is not a git repo, so it never shows a feature branch;
    // an absent branch beside a live folder is no proof of a merge.
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['no-branch']);

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
    expect(actions.some((action) => action.includes('merge not proven') && action.includes('positive merge evidence'))).toBe(true);
  });

  it('keeps the volumes when the verifier only skips, as for a closed issue with unmerged commits (PAN-5959)', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT.skipped);

    await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
  });

  it('keeps the folder, branches and volumes of a merged issue with uncommitted work (PAN-5979)', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mocks.checkWorkspaceUncommittedWork.mockResolvedValue({ clean: false, reason: `uncommitted changes in ${workspacePath}: src/wip.ts` });

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.checkWorkspaceUncommittedWork).toHaveBeenCalledWith(workspacePath, 'PAN-2054', undefined, { oldIndexTempsAreCache: true });
    expect(mocks.checkWorkspaceUncommittedWork.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.teardownWorkspaceDockerByName.mock.invocationCallOrder[0]);
    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
    expect(mocks.reapWorkerWorktrees).not.toHaveBeenCalled();
    expect(mocks.deleteLocalBranch).not.toHaveBeenCalled();
    expect(mocks.exec.mock.calls.some((call) => String(call[0]).startsWith('git push origin --delete'))).toBe(false);
    expect(actions.some((action) => action.includes('work kept') && action.includes('src/wip.ts'))).toBe(true);
  });

  it('keeps everything when the uncommitted-work check itself throws (PAN-5979)', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mocks.checkWorkspaceUncommittedWork.mockRejectedValue(new Error('EACCES'));

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
    expect(actions.some((action) => action.includes('uncommitted-work check failed: EACCES'))).toBe(true);
  });

  it('does not run the uncommitted-work check when the merge is not proven (PAN-5979)', async () => {
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);

    await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.checkWorkspaceUncommittedWork).not.toHaveBeenCalled();
  });

  it('records a warning when the Docker network is still present', async () => {
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['merged']);
    mocks.teardownWorkspaceDockerByName.mockResolvedValue({
      networkRemoved: false,
      steps: ['network still present'],
    });

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(actions.some((action) => action.includes('Docker network for feature-pan-2054 still present'))).toBe(true);
  });

  it('stops the stack of an unmerged issue but keeps its volumes (PAN-5959)', async () => {
    // Containers and networks still go, so leaked `_devnet` networks cannot
    // exhaust Docker's address pools, but the named volumes (the workspace's
    // database) stay with the unmerged work kept for recovery.
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledTimes(1);
    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: false });
    expect(actions).toContain('removed Docker stack for feature-pan-2054 (volumes kept)');
    expect(actions.some((action) => action.includes('skipped disk reap') && action.includes('merge not proven'))).toBe(true);
  });

  it('keeps the volumes and the folder when the merge check throws (PAN-5959)', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mocks.verifyBranchMergedImpl.mockRejectedValue(new Error('git unavailable'));

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
    expect(actions.some((action) => action.includes('merge check failed: git unavailable'))).toBe(true);
  });

  it('falls back to the removal door when git worktree remove fails (PAN-5959)', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    failGitWorktreeRemove();

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.removeWorkspaceDirectory).toHaveBeenCalledWith(workspacePath);
    expect(existsSync(workspacePath)).toBe(false);
    expect(actions).toContain(`removed workspace ${workspacePath}`);
    // The stale worktree entry is pruned before the branch delete, which git
    // would otherwise refuse ("used by worktree").
    const commands = mocks.exec.mock.calls.map((call) => String(call[0]));
    const prune = commands.indexOf('git worktree prune');
    expect(prune).toBeGreaterThan(-1);
    expect(mocks.exec.mock.invocationCallOrder[prune]).toBeLessThan(mocks.deleteLocalBranch.mock.invocationCallOrder[0]!);
  });

  it('reports a workspace the removal door cannot remove and keeps its row (PAN-5959)', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'ws-1', name: 'feature-pan-2054', path: join(projectPath, 'workspaces', 'feature-pan-2054') });
    failGitWorktreeRemove();
    mocks.removeWorkspaceDirectory.mockRejectedValue(new Error('Docker fallback also failed'));

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(existsSync(workspacePath)).toBe(true);
    expect(actions).toContain(`failed to remove workspace ${workspacePath}: Docker fallback also failed`);
    expect(actions).not.toContain(`removed workspace ${workspacePath}`);
    expect(mocks.archiveWorkspace).not.toHaveBeenCalled();
  });

  it('PAN-3920: removes worker worktrees and branches of a merged issue, never of an unmerged one', async () => {
    mocks.reapWorkerWorktrees.mockResolvedValue(['removed worker worktree /x/.swarm/worker-1']);
    const actions = await reapIssueResidue(projectPath, 'PAN-2054');
    expect(mocks.reapWorkerWorktrees).toHaveBeenCalledWith(projectPath, 'PAN-2054', { removeWorktrees: true });
    expect(actions).toContain('removed worker worktree /x/.swarm/worker-1');

    mocks.reapWorkerWorktrees.mockClear();
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);
    await reapIssueResidue(projectPath, 'PAN-2054');
    expect(mocks.reapWorkerWorktrees).not.toHaveBeenCalled();
  });

  it('PAN-5233/PAN-7130: archives a merged issue\'s row exactly once once the worktree directory is gone', async () => {
    const workspacePath = join(projectPath, 'workspaces', 'feature-pan-2054');
    mkdirSync(workspacePath, { recursive: true });
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'ws-1', name: 'feature-pan-2054', path: join(projectPath, 'workspaces', 'feature-pan-2054') });

    const actions = await reapIssueResidue(projectPath, 'pan-2054');

    expect(mocks.getWorkspaceForIssue).toHaveBeenCalledWith('PAN-2054');
    expect(mocks.archiveWorkspace).toHaveBeenCalledTimes(1);
    expect(mocks.archiveWorkspace).toHaveBeenCalledWith('ws-1');
    expect(actions).toContain('archived workspace row feature-pan-2054');
  });

  it('PAN-7130: archives the row of an unmerged issue whose folder is already gone', async () => {
    // The project's workspaces/ dir exists; only this feature's folder is gone.
    mkdirSync(join(projectPath, 'workspaces'), { recursive: true });
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'ws-1', name: 'feature-pan-2054', path: join(projectPath, 'workspaces', 'feature-pan-2054') });
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);

    const actions = await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.archiveWorkspace).toHaveBeenCalledWith('ws-1');
    expect(actions).toContain('archived workspace row feature-pan-2054');
    expect(mocks.deleteLocalBranch).not.toHaveBeenCalled();
  });

  it('PAN-5233: archives the row when the directory was already removed', async () => {
    mkdirSync(join(projectPath, 'workspaces'), { recursive: true });
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'ws-1', name: 'feature-pan-2054', path: join(projectPath, 'workspaces', 'feature-pan-2054') });

    await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.archiveWorkspace).toHaveBeenCalledWith('ws-1');
  });

  it('PAN-5233: keeps the row when the branch is unmerged and the directory stays', async () => {
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-2054'), { recursive: true });
    mocks.getWorkspaceForIssue.mockReturnValue({ id: 'ws-1', name: 'feature-pan-2054', path: join(projectPath, 'workspaces', 'feature-pan-2054') });
    mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);

    await reapIssueResidue(projectPath, 'PAN-2054');

    expect(mocks.archiveWorkspace).not.toHaveBeenCalled();
  });

  it('does not use execSync', () => {
    const source = readFileSync(join(process.cwd(), 'src/lib/cloister/reap-issue-residue.ts'), 'utf-8');
    expect(source).not.toContain('execSync');
  });

  describe('PAN-6066: patrol-path Docker hint and quiet no-op', () => {
    it('skips Docker teardown when the patrol snapshot shows no stack and no volumes', async () => {
      await reapIssueResidue(projectPath, 'PAN-2054', {
        dockerResidue: { stack: false, volumes: false },
      });

      expect(mocks.teardownWorkspaceDockerByName).not.toHaveBeenCalled();
    });

    it('tears down when the snapshot shows only volumes and the merge is proven', async () => {
      const actions = await reapIssueResidue(projectPath, 'PAN-2054', {
        dockerResidue: { stack: false, volumes: true },
      });

      expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: 'caches' });
      expect(actions.some((action) => action.includes('removed Docker stack for feature-pan-2054'))).toBe(true);
    });

    it('does not tear down kept volumes of an unmerged issue when the snapshot shows only volumes', async () => {
      mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);

      await reapIssueResidue(projectPath, 'PAN-2054', {
        dockerResidue: { stack: false, volumes: true },
      });

      expect(mocks.teardownWorkspaceDockerByName).not.toHaveBeenCalled();
    });

    it('tears down unconditionally when dockerResidue is null or omitted', async () => {
      await reapIssueResidue(projectPath, 'PAN-2054');
      expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: 'caches' });

      mocks.teardownWorkspaceDockerByName.mockClear();
      await reapIssueResidue(projectPath, 'PAN-2054', { dockerResidue: null });
      expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('pan-2054', { wipeVolumes: 'caches' });
    });

    it('returns no lines for a patrol-path call that did nothing', async () => {
      mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);

      const actions = await reapIssueResidue(projectPath, 'PAN-2054', {
        dockerResidue: { stack: false, volumes: false },
        silentWhenNothingDone: true,
      });

      expect(actions).toEqual([]);
    });

    it('still returns the skipped-disk-reap line when teardown ran', async () => {
      mocks.verifyBranchMergedImpl.mockResolvedValue(VERDICT['unmerged']);

      const actions = await reapIssueResidue(projectPath, 'PAN-2054', {
        dockerResidue: { stack: true, volumes: false },
        silentWhenNothingDone: true,
      });

      expect(actions.some((action) => action.includes('removed Docker stack for feature-pan-2054'))).toBe(true);
      expect(actions.some((action) => action.includes('skipped disk reap') && action.includes('merge not proven'))).toBe(true);
    });
  });
});
