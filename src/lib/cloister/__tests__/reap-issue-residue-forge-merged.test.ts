/**
 * PAN-5959: on a GitHub-tracked project the forge can report the issue's PR
 * merged while the feature branch carries code pushed after it. The reaper
 * force-removes the worktree, and may delete both branches, so a merged PR alone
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
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  agentsDir: '',
  mergedPr: null as null | {
    number: number;
    mergedAt: string;
    headRefOid: string;
    headRefName: string;
    baseRefName?: string;
    mergeCommit?: { oid: string } | null;
    isCrossRepository?: boolean;
  },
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
  fetchIssuePullRequest: vi.fn(async (issueId: string) => ({ issueId, pr: mocks.mergedPr })),
}));
// PAN-6772: the reaper's git runs through the git dir the registered checkout records; the
// fixture's project repository is that checkout.
const registered = vi.hoisted(() => ({ checkout: '' }));
vi.mock('../../git/trusted-git-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../git/trusted-git-env.js')>();
  return { ...actual, registeredWorktreeGitEnv: (_issueId: string, dir: string) => actual.trustedGitEnv(dir, registered.checkout) };
});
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
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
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
  let squashCommit: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'pan-5959-forge-merged-'));
    mocks.agentsDir = join(root, 'agents');
    const origin = join(root, 'origin.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);

    projectPath = join(root, 'project');
    registered.checkout = projectPath;
    mkdirSync(projectPath);
    git(projectPath, 'init', '-q', '-b', 'main');
    // Tracked, as in a real repo, so the worktree ignores `.swarm/` too.
    writeFileSync(join(projectPath, '.gitignore'), 'workspaces/\n.swarm/\n');
    git(projectPath, 'add', '.gitignore');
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
    squashCommit = git(projectPath, 'rev-parse', 'HEAD');

    mocks.mergedPr = {
      number: 7,
      mergedAt: '2026-12-03T12:00:00Z',
      headRefOid: prHead,
      headRefName: BRANCH,
      baseRefName: 'main',
      mergeCommit: { oid: squashCommit },
      isCrossRepository: false,
    };
    mocks.removeWorkspaceDirectory.mockImplementation(async (path: string) => {
      rmSync(path, { recursive: true, force: true });
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reaps a squash-merged issue whose branch tips equal the merged PR head, and keeps the branches (PAN-7991)', async () => {
    await reapIssueResidue(projectPath, ISSUE);

    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: 'caches' });
    expect(existsSync(workspacePath)).toBe(false);
    expect(hasLocalBranch(projectPath)).toBe(true);
    expect(hasRemoteBranch(projectPath)).toBe(true);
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
    mocks.mergedPr = { ...mocks.mergedPr!, number: 8, headRefName: 'strike/zzq-41' };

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

  /** Nothing reaped: folder, both branches and the volumes all kept. */
  async function expectNothingReaped(reason: string): Promise<void> {
    const actions = await reapIssueResidue(projectPath, ISSUE);
    expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: false });
    expect(existsSync(workspacePath)).toBe(true);
    expect(hasLocalBranch(projectPath)).toBe(true);
    expect(hasRemoteBranch(projectPath)).toBe(true);
    expect(actions.find((action) => action.includes('skipped disk reap'))).toContain(reason);
  }

  describe('uncommitted work in a merged workspace (PAN-5979)', () => {
    it('reaps nothing when a tracked file has an uncommitted change', async () => {
      writeFileSync(join(workspacePath, 'feature.txt'), 'edited, not committed\n');
      await expectNothingReaped('work kept');
    });

    it('reaps nothing when a change is staged', async () => {
      writeFileSync(join(workspacePath, 'staged.txt'), 'staged\n');
      git(workspacePath, 'add', 'staged.txt');
      await expectNothingReaped('staged.txt');
    });

    it('reaps nothing when the worktree holds an untracked file', async () => {
      mkdirSync(join(workspacePath, 'notes'));
      writeFileSync(join(workspacePath, 'notes', 'idea.md'), 'untracked\n');
      await expectNothingReaped('notes/idea.md');
    });

    it('reaps nothing when an untracked file sits under .pan/skills/ (content agents read)', async () => {
      mkdirSync(join(workspacePath, '.pan', 'skills', 'mine'), { recursive: true });
      writeFileSync(join(workspacePath, '.pan', 'skills', 'mine', 'SKILL.md'), 'skill\n');
      await expectNothingReaped('.pan/skills/mine/SKILL.md');
    });

    it('reaps nothing when an uncommitted draft sits under .pan/drafts/', async () => {
      mkdirSync(join(workspacePath, '.pan', 'drafts'), { recursive: true });
      writeFileSync(join(workspacePath, '.pan', 'drafts', 'zzq-41.md'), '# PRD\n');
      await expectNothingReaped('.pan/drafts/zzq-41.md');
    });

    it('reaps nothing when a .swarm/ worker worktree has uncommitted work', async () => {
      const worker = join(workspacePath, '.swarm', 'worker-1');
      git(projectPath, 'worktree', 'add', '-q', '-b', `${BRANCH}-worker-1`, worker, BRANCH);
      writeFileSync(join(worker, 'worker-wip.txt'), 'worker work\n');
      await expectNothingReaped('worker-wip.txt');
    });

    it('still reaps when the only changes are Overdeck pipeline state (.pan/continues, .overdeck runtime)', async () => {
      mkdirSync(join(workspacePath, '.pan', 'continues'), { recursive: true });
      writeFileSync(join(workspacePath, '.pan', 'continues', 'ZZQ-41.xbrief.json'), '{}\n');
      mkdirSync(join(workspacePath, '.overdeck'), { recursive: true });
      writeFileSync(join(workspacePath, '.overdeck', 'pipeline.jsonl'), '{}\n');

      await reapIssueResidue(projectPath, ISSUE);

      expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: 'caches' });
      expect(existsSync(workspacePath)).toBe(false);
      expect(hasLocalBranch(projectPath)).toBe(true);
    });
  });

  describe('work git status cannot see (PAN-5990)', () => {
    it('reaps nothing when a detached HEAD holds a commit on neither main nor the feature branch', async () => {
      git(workspacePath, 'switch', '-q', '--detach');
      commitFile(workspacePath, 'detached.txt', 'detached work\n', 'detached work');
      await expectNothingReaped('detached HEAD');
    });

    it('reaps nothing when the workspace holds a gitignored .env', async () => {
      writeFileSync(join(projectPath, '.git', 'info', 'exclude'), '.env\n');
      writeFileSync(join(workspacePath, '.env'), 'SECRET=local\n');
      await expectNothingReaped('gitignored files the reap would delete');
    });
  });

  describe('the merged PR must have merged into the target (PAN-5979)', () => {
    it('reaps nothing when the PR merged into another base', async () => {
      mocks.mergedPr = { ...mocks.mergedPr!, baseRefName: 'release' };
      await expectNothingReaped('merged into release, not main');
    });

    it('reaps nothing when the PR came from another repository', async () => {
      mocks.mergedPr = { ...mocks.mergedPr!, isCrossRepository: true };
      await expectNothingReaped('another repository');
    });

    it('reaps nothing when the forge does not say whether the PR is from a fork', async () => {
      mocks.mergedPr = { ...mocks.mergedPr!, isCrossRepository: undefined };
      await expectNothingReaped('does not say');
    });

    it('reaps nothing when the merge commit is not on the target', async () => {
      // The PR head is not on main (main holds only the squash commit).
      mocks.mergedPr = { ...mocks.mergedPr!, mergeCommit: { oid: prHead } };
      await expectNothingReaped('is not on origin/main');
    });

    it('reaps nothing when the PR reports no merge commit', async () => {
      mocks.mergedPr = { ...mocks.mergedPr!, mergeCommit: null };
      await expectNothingReaped('has no merge commit');
    });
  });

  describe('the post-merge delta (PAN-5979)', () => {
    it('reaps nothing when a commit after the PR head touches only .pan/skills/', async () => {
      commitFile(workspacePath, '.pan/skills/mine/SKILL.md', 'skill\n', 'add a skill');
      await expectNothingReaped('merge not proven');
    });

    it('still reaps when a commit after the PR head touches only .pan/continues/', async () => {
      commitFile(workspacePath, '.pan/continues/ZZQ-41.xbrief.json', '{}\n', 'chore: record status');

      await reapIssueResidue(projectPath, ISSUE);

      expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: 'caches' });
      expect(existsSync(workspacePath)).toBe(false);
    });

    it('still reaps when a commit after the PR head adds only a draft and a continue file (PAN-8279)', async () => {
      commitFile(workspacePath, '.pan/drafts/zzq-41.md', '# PRD\n', 'chore: draft');
      commitFile(workspacePath, '.pan/continues/ZZQ-41.xbrief.json', '{}\n', 'chore: record status');

      const actions = await reapIssueResidue(projectPath, ISSUE);

      expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: 'caches' });
      expect(existsSync(workspacePath)).toBe(false);
      expect(actions.filter((action) => /not proven|work kept/.test(action))).toEqual([]);
    });

    it('reaps nothing when a commit after the PR head is reverted (an empty diff is not proof)', async () => {
      commitFile(workspacePath, 'more.txt', 'post-merge work\n', 'post-merge work');
      git(workspacePath, 'revert', '--no-edit', 'HEAD');
      await expectNothingReaped('merge not proven');
    });

    it('reaps nothing when a merge of main into the branch adds its own code', async () => {
      git(workspacePath, 'fetch', '-q', 'origin', 'main');
      git(workspacePath, 'merge', '-q', '--no-ff', '--no-commit', 'origin/main');
      writeFileSync(join(workspacePath, 'resolution.txt'), 'code added in the merge\n');
      git(workspacePath, 'add', 'resolution.txt');
      git(workspacePath, 'commit', '-q', '-m', 'merge main');

      await expectNothingReaped('merge not proven');
    });

    it('still reaps after a clean merge of main into the branch', async () => {
      git(workspacePath, 'fetch', '-q', 'origin', 'main');
      git(workspacePath, 'merge', '-q', '--no-ff', '-m', 'merge main', 'origin/main');

      await reapIssueResidue(projectPath, ISSUE);

      expect(mocks.teardownWorkspaceDockerByName).toHaveBeenCalledWith('zzq-41', { wipeVolumes: 'caches' });
      expect(existsSync(workspacePath)).toBe(false);
    });
  });
});
