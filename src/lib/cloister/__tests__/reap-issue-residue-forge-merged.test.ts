/**
 * PAN-5959: on a GitHub-tracked project the forge can report the issue's PR
 * merged while the feature branch carries code pushed after it. The reaper
 * force-removes the worktree and deletes both branches, so a merged PR alone
 * must not let it reap: every feature branch tip has to be covered by the
 * merge. The close-out keeps its forge-first shortcut.
 *
 * A real monorepo with a bare `origin`, a real worktree and a squash merge
 * live in a temp directory, so the close-out verifier and the reaper's git
 * steps run for real. Docker, the forge lookup, the repo resolver and the
 * terminal backends are mocked; the made-up ZZQ prefix resolves to no project.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  agentsDir: '',
  mergedPr: null as null | { number: number; mergedAt: string; headRefOid: string; headRefName: string },
  teardownWorkspaceDockerByName: vi.fn(async () => ({ networkRemoved: true, steps: ['Stopped Docker stack'] })),
  removeWorkspaceDirectory: vi.fn(async (_path: string) => {}),
}));

vi.mock('../../tmux.js', () => ({
  killSession: vi.fn(() => Effect.void),
  listSessionNames: vi.fn(() => Effect.succeed([])),
}));
vi.mock('../../terminal-backends/launch.js', () => ({ closeIssuePanes: vi.fn(async () => []) }));
vi.mock('../../workspace-manager/docker.js', () => ({
  teardownWorkspaceDockerByName: mocks.teardownWorkspaceDockerByName,
}));
vi.mock('../../workspace-manager/remove-directory.js', () => ({
  removeWorkspaceDirectory: mocks.removeWorkspaceDirectory,
}));
vi.mock('../../workspaces/worker-worktrees.js', () => ({ reapWorkerWorktrees: vi.fn(async () => []) }));
vi.mock('../../workspaces/resolver.js', () => ({ getWorkspaceForIssue: vi.fn(() => null) }));
vi.mock('../../workspaces/writer.js', () => ({ archiveWorkspace: vi.fn(async () => {}) }));
vi.mock('../../agents/state-dir-removal.js', () => ({ pruneAgentStateDir: vi.fn(async () => ({ removed: [] })) }));
vi.mock('../advisory-followup-patrol.js', () => ({ flushAdvisoryFollowupsBeforeReap: vi.fn(async () => {}) }));
vi.mock('../../paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../paths.js')>()),
  get AGENTS_DIR() {
    return mocks.agentsDir;
  },
}));
vi.mock('../../overdeck/pull-requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../overdeck/pull-requests.js')>()),
  fetchIssuePullRequest: vi.fn(async (issueId: string) => ({ issueId, pr: mocks.mergedPr })),
}));
vi.mock('../../project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../project-repos.js')>()),
  // A monorepo: the verifier falls back to the project root.
  resolveProjectReposForIssue: vi.fn(() => null),
}));

import { reapIssueResidue } from '../reap-issue-residue.js';
import { verifyBranchMergedImpl } from '../../lifecycle/verify-merged.js';

const ISSUE = 'ZZQ-41';
const BRANCH = 'feature/zzq-41';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
}

function hasLocalBranch(repo: string): boolean {
  return git(repo, 'branch', '--list', BRANCH) !== '';
}

function hasRemoteBranch(repo: string): boolean {
  return git(repo, 'ls-remote', '--heads', 'origin', BRANCH) !== '';
}

describe('reapIssueResidue when the forge reports a merged PR (PAN-5959)', () => {
  let root: string;
  let projectPath: string;
  let workspacePath: string;
  let prHead: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'pan-5959-forge-merged-'));
    mocks.agentsDir = join(root, 'agents');
    const origin = join(root, 'origin.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);

    projectPath = join(root, 'project');
    mkdirSync(projectPath);
    git(projectPath, 'init', '-q', '-b', 'main');
    writeFileSync(join(projectPath, '.gitignore'), 'workspaces/\n');
    commitFile(projectPath, 'README.md', 'base\n', 'base');
    git(projectPath, 'remote', 'add', 'origin', origin);

    // The issue's worktree, its PR head pushed, then squash-merged into main.
    workspacePath = join(projectPath, 'workspaces', 'feature-zzq-41');
    git(projectPath, 'worktree', 'add', '-q', '-b', BRANCH, workspacePath);
    commitFile(workspacePath, 'feature.txt', 'work\n', 'feature work');
    prHead = git(workspacePath, 'rev-parse', 'HEAD');
    git(workspacePath, 'push', '-q', 'origin', BRANCH);
    git(projectPath, 'merge', '-q', '--squash', BRANCH);
    git(projectPath, 'commit', '-q', '-m', 'feature work (#7)');
    git(projectPath, 'push', '-q', 'origin', 'main');

    mocks.mergedPr = { number: 7, mergedAt: '2026-12-03T12:00:00Z', headRefOid: prHead, headRefName: BRANCH };
    mocks.removeWorkspaceDirectory.mockImplementation(async (path: string) => {
      rmSync(path, { recursive: true, force: true });
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reaps a squash-merged issue whose branch tips equal the merged PR head', async () => {
    await reapIssueResidue(projectPath, ISSUE);

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: true });
    expect(existsSync(workspacePath)).toBe(false);
    expect(hasLocalBranch(projectPath)).toBe(false);
    expect(hasRemoteBranch(projectPath)).toBe(false);
  });

  it('reaps nothing when the local branch has a code commit after the merged PR head', async () => {
    commitFile(workspacePath, 'more.txt', 'post-merge work\n', 'post-merge work');

    const actions = await reapIssueResidue(projectPath, ISSUE);

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: false });
    expect(existsSync(join(workspacePath, 'more.txt'))).toBe(true);
    expect(hasLocalBranch(projectPath)).toBe(true);
    expect(hasRemoteBranch(projectPath)).toBe(true);
    expect(actions.some((action) => action.includes('merge not proven'))).toBe(true);
  });

  it('reaps nothing when only the remote branch has a code commit after the merged PR head', async () => {
    const clone = join(root, 'clone');
    git(root, 'clone', '-q', '-b', BRANCH, join(root, 'origin.git'), clone);
    commitFile(clone, 'remote-only.txt', 'pushed elsewhere\n', 'remote-only work');
    git(clone, 'push', '-q', 'origin', BRANCH);
    const remoteTip = git(clone, 'rev-parse', 'HEAD');

    await reapIssueResidue(projectPath, ISSUE);

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
    expect(hasLocalBranch(projectPath)).toBe(true);
    expect(git(projectPath, 'ls-remote', '--heads', 'origin', BRANCH)).toContain(remoteTip);
  });

  it('reaps nothing when the merged PR came from another branch (a strike) and the feature branch is unmerged', async () => {
    commitFile(workspacePath, 'more.txt', 'feature-only work\n', 'feature-only work');
    mocks.mergedPr = { number: 8, mergedAt: '2026-12-03T12:00:00Z', headRefOid: prHead, headRefName: 'strike/zzq-41' };

    await reapIssueResidue(projectPath, ISSUE);

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
    expect(hasLocalBranch(projectPath)).toBe(true);
  });

  it('keeps the close-out answer: without requireBranchCovered a merged PR still verifies at once', async () => {
    commitFile(workspacePath, 'more.txt', 'post-merge work\n', 'post-merge work');

    const plain = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath });
    const covered = await verifyBranchMergedImpl({ issueId: ISSUE, projectPath }, { requireBranchCovered: true });

    expect(plain).toMatchObject({ success: true, skipped: false });
    expect(plain.details?.[0]).toContain('Pull request #7 merged');
    expect(covered.success).toBe(false);
  });
});
