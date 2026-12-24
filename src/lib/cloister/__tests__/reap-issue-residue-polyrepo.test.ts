/**
 * PAN-5959: a polyrepo project's root holds no feature branch (MYN's root is
 * not a git repo at all), so the reaper must judge the merge from each member
 * repo. A closed issue with an unmerged member branch keeps its volumes and its
 * folder; one merged in every member repo is reaped.
 *
 * The member repos are real git repos in a temp directory, so the close-out
 * verifier runs for real. Docker, the forge lookup, the repo resolver and the
 * terminal backends are mocked; nothing outside the temp directory is touched.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  agentsDir: '',
  repos: [] as Array<{ repoKey: string; repoPath: string }>,
  teardownWorkspaceDockerByName: vi.fn(async () => ({ networkRemoved: true, steps: ['Stopped Docker stack'] })),
  removeWorkspaceDirectory: vi.fn(async (_path: string) => {}),
}));

// PAN-7304: the reaper asks the tracker once more right before it deletes.
vi.mock('../issue-closed.js', () => ({ confirmClosedForRemoval: vi.fn(async () => null) }));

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
  // The forge finds no merged PR, so only the member repos can prove a merge.
  fetchIssuePullRequest: vi.fn(async (issueId: string) => ({ issueId, pr: null })),
}));
vi.mock('../../project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../project-repos.js')>()),
  resolveProjectReposForIssue: vi.fn(() => mocks.repos.map((repo, index) => ({
    projectKey: 'myn-like',
    projectPath: '',
    repoKey: repo.repoKey,
    repoPath: repo.repoPath,
    forge: 'github',
    sourceBranch: 'feature/min-77',
    targetBranch: 'main',
    mergeOrder: index,
    required: true,
  }))),
}));

import { reapIssueResidue } from '../reap-issue-residue.js';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

/** A member repo on `main` whose `feature/min-77` branch is merged into main or not. */
function memberRepo(dir: string, merged: boolean): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'base\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'feature/min-77');
  writeFileSync(join(dir, 'feature.txt'), 'work\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'feature work');
  git(dir, 'checkout', '-q', 'main');
  if (merged) git(dir, 'merge', '-q', '--no-ff', '-m', 'merge feature', 'feature/min-77');
}

describe('reapIssueResidue on a polyrepo project (PAN-5959)', () => {
  let root: string;
  let projectPath: string;
  let workspacePath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'pan-5959-polyrepo-'));
    // The project root is a plain directory, not a git repo.
    projectPath = join(root, 'project');
    workspacePath = join(projectPath, 'workspaces', 'feature-min-77');
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(join(workspacePath, 'notes.txt'), 'unmerged work\n');
    mocks.agentsDir = join(root, 'agents');
    mocks.removeWorkspaceDirectory.mockImplementation(async (path: string) => {
      rmSync(path, { recursive: true, force: true });
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function withMembers(fe: boolean, api: boolean): void {
    memberRepo(join(root, 'repos', 'fe'), fe);
    memberRepo(join(root, 'repos', 'api'), api);
    mocks.repos = [
      { repoKey: 'fe', repoPath: join(root, 'repos', 'fe') },
      { repoKey: 'api', repoPath: join(root, 'repos', 'api') },
    ];
  }

  it('keeps the volumes and the folder of a closed issue with an unmerged member branch', async () => {
    withMembers(true, false);

    const actions = await reapIssueResidue(projectPath, 'MIN-77');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('min-77', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
    expect(mocks.removeWorkspaceDirectory).not.toHaveBeenCalled();
    expect(actions.some((action) => action.includes('skipped disk reap') && action.includes('merge not proven'))).toBe(true);
  });

  it('keeps the volumes and the folder when no member repo has the branch', async () => {
    mocks.repos = [];
    for (const key of ['fe', 'api']) {
      const dir = join(root, 'repos', key);
      memberRepo(dir, false);
      git(dir, 'branch', '-q', '-D', 'feature/min-77');
      mocks.repos.push({ repoKey: key, repoPath: dir });
    }

    await reapIssueResidue(projectPath, 'MIN-77');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('min-77', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
  });

  it('keeps everything when a member worktree inside the folder has uncommitted work (PAN-5979)', async () => {
    withMembers(true, true);
    const feWorktree = join(workspacePath, 'fe');
    git(join(root, 'repos', 'fe'), 'worktree', 'add', '-q', feWorktree, 'feature/min-77');
    writeFileSync(join(feWorktree, 'wip.txt'), 'not committed\n');

    const actions = await reapIssueResidue(projectPath, 'MIN-77');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('min-77', { wipeVolumes: false });
    expect(mocks.removeWorkspaceDirectory).not.toHaveBeenCalled();
    expect(existsSync(join(feWorktree, 'wip.txt'))).toBe(true);
    expect(actions.find((action) => action.includes('skipped disk reap'))).toContain('wip.txt');
  });

  it('wipes the volumes and reaps the folder once every member branch is merged', async () => {
    withMembers(true, true);

    await reapIssueResidue(projectPath, 'MIN-77');

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('min-77', { wipeVolumes: 'caches' });
    expect(mocks.removeWorkspaceDirectory).toHaveBeenCalledWith(workspacePath);
    expect(existsSync(workspacePath)).toBe(false);
  });
});
