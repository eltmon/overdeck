/**
 * PAN-5932: verification runs only in a workspace that is its own worktree on
 * the issue's branch. A metadata-only directory inside the primary checkout
 * resolved git to the primary repo, so verification recorded main's HEAD and
 * ran its gates against main's code.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockRoots, mockSupervised, mockSnapshotHeads, mockEmitActivity } = vi.hoisted(() => ({
  mockRoots: vi.fn(),
  mockSupervised: vi.fn(async () => ({ outcome: 'passed' })),
  mockSnapshotHeads: vi.fn(async () => 'a'.repeat(40)),
  mockEmitActivity: vi.fn(),
}));

vi.mock('../../../../src/lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
vi.mock('../../../../src/lib/activity-logger.js', () => ({ emitActivityEntry: mockEmitActivity }));
vi.mock('../../../../src/lib/project-repos.js', () => ({
  resolveWorkspaceRepoRoots: mockRoots,
  resolveProjectReposForIssue: vi.fn(() => []),
}));
vi.mock('../../../../src/lib/projects.js', () => ({
  findProjectByPath: vi.fn(() => null),
  resolveProjectFromIssueSync: vi.fn(() => null),
}));
vi.mock('../../../../src/lib/cloister/verification-worker-supervisor.js', () => ({
  isVerificationWorkerActive: vi.fn(() => false),
  markVerificationWorkerAdmissionPhase: vi.fn(),
  runSupervisedVerification: mockSupervised,
}));
vi.mock('../../../../src/lib/git-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/git-utils.js')>();
  return { ...actual, snapshotWorkspaceHeads: mockSnapshotHeads };
});

import { readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';
import { runVerificationForIssue } from '../../../../src/lib/cloister/verification-runner.js';
import { checkWorkspaceIsWorktree, isMetadataOnlyWorkspaceDir, worktreeDoorRefusal, type WorktreeGit } from '../../../../src/lib/cloister/workspace-worktree-check.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function root(dir: string, sourceBranch = 'feature/pan-1') {
  return [{ repoKey: 'pan-1', dir, sourceBranch, targetBranch: 'main', isPolyrepo: false }];
}

let tempDir: string;
let primary: string;
let workspace: string;

beforeEach(() => {
  delete process.env.OVERDECK_VERIFICATION_WORKER;
  vi.clearAllMocks();
  mockSupervised.mockResolvedValue({ outcome: 'passed' });
  tempDir = mkdtempSync(join(tmpdir(), 'pan-5932-'));
  primary = join(tempDir, 'primary');
  workspace = join(primary, 'workspaces', 'feature-pan-1');
  mkdirSync(primary);
  git(primary, 'init', '-b', 'main');
  git(primary, 'config', 'user.email', 'test@example.com');
  git(primary, 'config', 'user.name', 'Test User');
  writeFileSync(join(primary, 'README.md'), 'main\n');
  git(primary, 'add', 'README.md');
  git(primary, 'commit', '-m', 'initial');
  git(primary, 'branch', 'feature/pan-1');
  mockRoots.mockImplementation((_issueId: string, workspacePath: string) => root(workspacePath));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function makeMetadataOnlyWorkspace(): void {
  mkdirSync(join(workspace, '.overdeck'), { recursive: true });
  mkdirSync(join(workspace, '.pan'), { recursive: true });
}

describe('checkWorkspaceIsWorktree (PAN-5932)', () => {
  it('refuses a metadata-only directory that git resolves to the enclosing primary repo', async () => {
    makeMetadataOnlyWorkspace();

    const refusal = await checkWorkspaceIsWorktree('PAN-1', workspace);

    expect(refusal?.detail).toContain('is not its own worktree');
    expect(refusal?.detail).toContain(primary);
    expect(refusal?.fix).toContain('pan workspace create PAN-1');
    expect(isMetadataOnlyWorkspaceDir(workspace)).toBe(true);
  });

  it('refuses a worktree on the wrong branch', async () => {
    git(primary, 'branch', 'feature/other');
    git(primary, 'worktree', 'add', workspace, 'feature/other');

    const refusal = await checkWorkspaceIsWorktree('PAN-1', workspace);

    expect(refusal?.detail).toContain('is on feature/other, not feature/pan-1');
    expect(refusal?.fix).toContain(`git -C ${workspace} switch feature/pan-1`);
    expect(refusal?.fix).not.toContain('pan workspace create');
  });

  it('refuses a worktree on a detached HEAD', async () => {
    git(primary, 'worktree', 'add', '--detach', workspace, 'main');

    expect((await checkWorkspaceIsWorktree('PAN-1', workspace))?.detail).toContain('detached HEAD');
  });

  it('accepts a worktree on the issue branch', async () => {
    git(primary, 'worktree', 'add', workspace, 'feature/pan-1');

    expect(await checkWorkspaceIsWorktree('PAN-1', workspace)).toBeNull();
    expect(isMetadataOnlyWorkspaceDir(workspace)).toBe(false);
  });

  it('expects strike/<id> in a strike workspace', async () => {
    const strike = join(primary, 'workspaces', 'feature-pan-1-strike');
    git(primary, 'branch', 'strike/pan-1');
    git(primary, 'worktree', 'add', strike, 'strike/pan-1');

    expect(await checkWorkspaceIsWorktree('PAN-1', strike)).toBeNull();
  });

  it('skips a symlinked polyrepo member, which has no feature branch by design', async () => {
    const wrapper = join(primary, 'workspaces', 'feature-pan-1');
    mkdirSync(wrapper, { recursive: true });
    const docs = join(wrapper, 'docs');
    symlinkSync(primary, docs);
    mockRoots.mockReturnValue([{ repoKey: 'docs', dir: docs, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true }]);

    expect(await checkWorkspaceIsWorktree('PAN-1', wrapper)).toBeNull();
  });

  it('reports a git failure as an unreadable workspace, not a missing worktree', async () => {
    mkdirSync(workspace, { recursive: true });
    const failing: WorktreeGit = async () => {
      throw Object.assign(new Error('Command failed: git rev-parse --show-toplevel'), { stderr: 'fatal: index file corrupt\nmore detail\n' });
    };

    const refusal = await checkWorkspaceIsWorktree('PAN-1', workspace, failing);

    expect(refusal).toMatchObject({ kind: 'git-failed' });
    expect(refusal?.detail).toBe(`could not read the workspace ${workspace} (git failed: fatal: index file corrupt)`);
    expect(refusal?.fix).toContain(`git -C ${workspace} status`);
    expect(refusal?.fix).not.toContain('pan workspace create');
  });

  it('reports a git timeout, or a failing branch read, as an unreadable workspace', async () => {
    git(primary, 'worktree', 'add', workspace, 'feature/pan-1');
    const timedOut: WorktreeGit = async () => {
      throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', stderr: '' });
    };
    expect((await checkWorkspaceIsWorktree('PAN-1', workspace, timedOut))?.detail).toContain('(git failed: git timed out (SIGTERM))');

    const branchFails: WorktreeGit = async (args, cwd) => {
      if (args[0] === 'branch') throw Object.assign(new Error('Command failed'), { stderr: 'fatal: unable to read HEAD\n' });
      return git(cwd, ...args);
    };
    expect(await checkWorkspaceIsWorktree('PAN-1', workspace, branchFails)).toMatchObject({
      kind: 'git-failed', detail: expect.stringContaining('fatal: unable to read HEAD'),
    });
  });

  it('treats "not a git repository" and a missing directory as no worktree', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'pan-5932-outside-'));
    try {
      mockRoots.mockReturnValue(root(outside));
      expect(await checkWorkspaceIsWorktree('PAN-1', outside)).toMatchObject({ kind: 'not-a-worktree', fix: expect.stringContaining('pan workspace create PAN-1') });
      mockRoots.mockReturnValue(root(join(outside, 'gone')));
      expect(await checkWorkspaceIsWorktree('PAN-1', join(outside, 'gone'))).toMatchObject({ kind: 'not-a-worktree' });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('worktreeDoorRefusal answers 409 with the fix, or null for a good worktree', async () => {
    makeMetadataOnlyWorkspace();
    expect(await worktreeDoorRefusal('PAN-1', workspace)).toMatchObject({
      status: 409, body: { success: false, reason: 'not-a-worktree', hint: expect.stringContaining('pan workspace create PAN-1') },
    });

    rmSync(workspace, { recursive: true, force: true });
    git(primary, 'worktree', 'add', workspace, 'feature/pan-1');
    expect(await worktreeDoorRefusal('PAN-1', workspace)).toBeNull();
  });

  it('refuses a degraded polyrepo resolution', async () => {
    mockRoots.mockReturnValue([{ ...root(workspace)[0], degradedPolyrepo: true }]);

    expect((await checkWorkspaceIsWorktree('PAN-1', workspace))?.detail).toContain('no member repo worktree');
  });
});

describe('snapshotWorkspaceHeads never reads a head through an enclosing repo (PAN-5932)', () => {
  it('returns no head for a metadata-only dir, and the real head for a worktree', async () => {
    const { snapshotWorkspaceHeads } = await vi.importActual<typeof import('../../../../src/lib/git-utils.js')>('../../../../src/lib/git-utils.js');
    const { trustedGitEnv } = await vi.importActual<typeof import('../../../../src/lib/git/trusted-git-env.js')>('../../../../src/lib/git/trusted-git-env.js');
    // PAN-6772: the head is read through the git dir `primary`, the registered checkout, records.
    const registered = (_issueId: string, root: { dir: string }) => trustedGitEnv(root.dir, primary);
    makeMetadataOnlyWorkspace();
    expect(await snapshotWorkspaceHeads('PAN-1', workspace, registered)).toBeUndefined();

    rmSync(workspace, { recursive: true, force: true });
    git(primary, 'worktree', 'add', workspace, 'feature/pan-1');
    expect(await snapshotWorkspaceHeads('PAN-1', workspace, registered)).toBe(git(workspace, 'rev-parse', 'HEAD'));
  });
});

describe('runVerificationForIssue refuses a non-worktree workspace (PAN-5932)', () => {
  it('refuses a metadata-only dir, journals the refusal, and records no head', async () => {
    makeMetadataOnlyWorkspace();

    const outcome = await Effect.runPromise(runVerificationForIssue('PAN-1', workspace, { isRemote: false }, 'request-review'));

    expect(outcome).toMatchObject({ outcome: 'error' });
    expect(outcome.outcome === 'error' && outcome.message).toContain('pan workspace create PAN-1');
    expect(mockSupervised).not.toHaveBeenCalled();
    expect(mockSnapshotHeads).not.toHaveBeenCalled();
    const journal = readPipelineJournal(workspace);
    expect(journal.map((entry) => entry.type)).toEqual(['verification.refused']);
    expect(journal[0]).toMatchObject({ issueId: 'PAN-1', source: 'request-review', data: { reason: 'not-a-worktree' } });
    expect(journal.some((entry) => entry.type === 'verification.started')).toBe(false);
    expect(mockEmitActivity).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'PAN-1', level: 'warn' }));
  });

  it('refuses a worktree on the wrong branch', async () => {
    git(primary, 'branch', 'feature/other');
    git(primary, 'worktree', 'add', workspace, 'feature/other');

    const outcome = await Effect.runPromise(runVerificationForIssue('PAN-1', workspace, { isRemote: false }, 'request-review'));

    expect(outcome).toMatchObject({ outcome: 'error' });
    expect(mockSupervised).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace).map((entry) => entry.type)).toEqual(['verification.refused']);
  });

  it('runs verification in a worktree on the issue branch', async () => {
    git(primary, 'worktree', 'add', workspace, 'feature/pan-1');

    const outcome = await Effect.runPromise(runVerificationForIssue('PAN-1', workspace, { isRemote: false }, 'request-review'));

    expect(outcome).toEqual({ outcome: 'passed' });
    expect(mockSupervised).toHaveBeenCalledTimes(1);
    expect(readPipelineJournal(workspace).some((entry) => entry.type === 'verification.refused')).toBe(false);
  });

  it('does not check a remote workspace locally', async () => {
    const outcome = await Effect.runPromise(runVerificationForIssue('PAN-1', '/remote/feature-pan-1', { isRemote: true, vmName: 'vm' }, 'request-review'));

    expect(outcome).toEqual({ outcome: 'passed' });
    expect(mockRoots).not.toHaveBeenCalled();
  });
});
