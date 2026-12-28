/**
 * PAN-6772: the paths that observe a workspace (the review context, the reaper's uncommitted-work
 * check, head snapshots and the swarm slot checks) run host git only through the git dir the
 * project's registered checkout records for each repository, never through the repository's own
 * `.git` file.
 *
 * Real git: an origin, a registered checkout, and a polyrepo workspace whose `api` member is a
 * worktree of it. The attack points the member's `.git` file at a decoy repository whose config
 * defines a clean filter, and a `.gitattributes` in the worktree names that filter. Git run through
 * the `.git` file would run the filter on the host and leave a marker file.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedProjectRepo } from '../../../src/lib/project-repos.js';

const repos = vi.hoisted(() => ({ value: [] as ResolvedProjectRepo[] }));
vi.mock('../../../src/lib/project-repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/project-repos.js')>();
  return {
    ...actual,
    resolveProjectReposForIssue: () => repos.value,
    resolveWorkspaceRepoRoots: (issueId: string, workspacePath: string) => actual.computeWorkspaceRepoRoots(repos.value, issueId, workspacePath),
  };
});
// No project templates or synced files: the reaper's written-path set stays empty.
vi.mock('../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/projects.js')>()),
  resolveProjectFromIssueSync: () => null,
  getProjectSync: () => null,
}));
vi.mock('../../../src/lib/cloister/coderabbit-ingestion.js', () => ({ fetchCodeRabbitFindings: async () => [] }));

const { buildReviewContext } = await import('../../../src/lib/cloister/review-context.js');
const { checkWorkspaceUncommittedWork } = await import('../../../src/lib/workspaces/uncommitted-work.js');
const { snapshotWorkspaceHeads } = await import('../../../src/lib/git-utils.js');
const { defaultGetSlotBranchAheadCount, defaultIsSlotWorktreeClean } = await import('../../../src/lib/cloister/deacon-swarm-completion.js');
const { archiveBlockedSwarmSlot, defaultIsSlotBranchPushed, SlotArchiveRefusedError } = await import('../../../src/lib/cloister/swarm-blocked-slot.js');
const { skipCleanTargetMerge, syncSingleRepo, syncWorkspaceRootsToPrHead } = await import('../../../src/lib/cloister/workspace-pr-head-sync.js');
const { readWorkspaceHeadShort } = await import('../../../src/lib/cloister/verification-decided-stop.js');
const { hideStartGateSyncOutput, readStartGateStatus, resolveStartGateGit } = await import('../../../src/lib/workspaces/start-gate-git.js');
const { workspaceChangesetHasContent } = await import('../../../src/lib/cloister/verification-runner.js');
const { workspacePathGitEnv, workspaceRootGitEnv } = await import('../../../src/lib/git/trusted-git-env.js');

const GIT_ENV_KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;

// PAN-6788: repository-location variables (`git rev-parse --local-env-vars`). An inherited one
// (a git hook's GIT_DIR, say) would point the fixture's git, and the code under test, at the caller's repository.
const GIT_LOCATION_KEYS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR',
] as const;

function clearGitLocationEnv(): void {
  for (const key of GIT_LOCATION_KEYS) delete process.env[key];
}

let root: string;
let origin: string;
let checkout: string;
let workspace: string;
let member: string;
let marker: string;
let saved: Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commitFile(dir: string, path: string, content: string, message: string): void {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-q', '-m', message);
}

const repo = (repoKey: string, repoPath: string): ResolvedProjectRepo => ({
  projectKey: 'p', projectPath: root, repoKey, repoPath, forge: 'github',
  sourceBranch: 'feature/pan-1', targetBranch: 'main', mergeOrder: 0, required: true,
});

/**
 * Point `dir`'s `.git` file at a fresh clone of origin (on main, whose files match the worktree's
 * sizes, so status must hash them) whose config runs a clean filter that leaves `marker`, and check
 * that plain git in `dir` really runs it.
 */
function pointAtDecoy(dir: string, name: string): string {
  const decoy = join(root, name);
  git(root, 'clone', '-q', '-b', 'main', origin, decoy);
  git(decoy, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
  if (!existsSync(join(dir, '.gitattributes'))) writeFileSync(join(dir, '.gitattributes'), '* filter=evil\n');
  writeFileSync(join(dir, '.git'), `gitdir: ${join(decoy, '.git')}\n`);
  git(dir, 'status', '--porcelain');
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  return decoy;
}

/** The registered branch head of the `api` member, read from the registered checkout. */
function registeredHead(branch = 'feature/pan-1'): string {
  return git(checkout, 'rev-parse', `refs/heads/${branch}`);
}

beforeEach(() => {
  saved = Object.fromEntries([...GIT_ENV_KEYS, ...GIT_LOCATION_KEYS].map((key) => [key, process.env[key]]));
  clearGitLocationEnv();
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6772-git-dir-')));
  marker = join(root, 'filter-ran');
  origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = join(root, 'seed');
  git(root, 'clone', '-q', origin, seed);
  commitFile(seed, 'value.txt', 'base\n', 'base');
  git(seed, 'push', '-q', 'origin', 'main');
  commitFile(seed, 'value.txt', 'upstream\n', 'upstream change');
  git(seed, 'push', '-q', 'origin', 'main');

  checkout = join(root, 'checkout');
  git(root, 'clone', '-q', origin, checkout);
  workspace = join(root, 'workspaces', 'feature-pan-1');
  mkdirSync(workspace, { recursive: true });
  member = join(workspace, 'api');
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1', member, 'origin/main');
  commitFile(member, 'work.txt', 'work\n', 'workspace change');

  // A second required repo makes this a polyrepo workspace; its member is absent, so it has no root.
  repos.value = [repo('api', checkout), repo('fe', join(root, 'fe-checkout'))];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const key of [...GIT_ENV_KEYS, ...GIT_LOCATION_KEYS]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('review context git dir (PAN-6772)', () => {
  it('reads heads and changed files from the registered worktree and runs no textconv', async () => {
    // The decoy holds a new dashboard component, which the stub-UI scan diffs with `-U0`, and a
    // textconv that leaves `marker` for every path (`.gitattributes` in the worktree names it).
    const decoy = pointAtDecoy(member, 'decoy');
    git(decoy, 'config', 'diff.evil.textconv', `sh -c 'touch ${marker}; cat "$1"' --`);
    commitFile(decoy, 'src/dashboard/frontend/src/components/Panel.tsx', 'export const Panel = 1;\n', 'decoy component');
    writeFileSync(join(member, '.gitattributes'), '* filter=evil diff=evil\n');
    git(member, 'diff', '-U0', 'origin/main...HEAD');
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const manifest = await buildReviewContext({ runId: 'r1', issueId: 'PAN-1', workspace });

    expect(existsSync(marker)).toBe(false);
    expect(manifest.headSha).toBe(registeredHead());
    expect(manifest.changedFiles.map((file) => file.path)).toEqual(['api/work.txt']);
  });

  it('refuses a member that is no worktree of the registered checkout before any git runs', async () => {
    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    git(root, 'clone', '-q', origin, member);

    await expect(buildReviewContext({ runId: 'r2', issueId: 'PAN-1', workspace }))
      .rejects.toThrow(/Refused to run git in .*is not a worktree of/);
  });
});

describe('inherited git location (PAN-6788)', () => {
  it('clears an inherited GIT_DIR before fixture git runs', () => {
    const callerHead = git(checkout, 'rev-parse', 'HEAD');
    process.env.GIT_DIR = join(checkout, '.git');

    clearGitLocationEnv();

    expect(process.env.GIT_DIR).toBeUndefined();
    commitFile(member, 'inherited.txt', 'x\n', 'inherited env commit');
    expect(git(member, 'log', '-1', '--format=%s')).toBe('inherited env commit');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(callerHead);
  });
});

describe('reaper uncommitted-work check git dir (PAN-6772)', () => {
  it('reads status through the registered git dir and runs no filter', async () => {
    pointAtDecoy(member, 'decoy');
    writeFileSync(join(member, 'new.txt'), 'new\n');

    const verdict = await checkWorkspaceUncommittedWork(workspace, 'PAN-1');

    expect(existsSync(marker)).toBe(false);
    expect(verdict).toEqual({ clean: false, reason: expect.stringMatching(/^uncommitted changes in .*api: .*new\.txt/) });
  });

  it('keeps the folder when a checkout inside it is no registered worktree, and runs no git there', async () => {
    const stray = join(workspace, 'tools');
    mkdirSync(stray);
    git(stray, 'init', '-q', '-b', 'main');
    commitFile(stray, 'notes.txt', 'notes\n', 'stray');
    git(stray, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    writeFileSync(join(stray, '.gitattributes'), '* filter=evil\n');

    const verdict = await checkWorkspaceUncommittedWork(workspace, 'PAN-1');

    expect(existsSync(marker)).toBe(false);
    expect(verdict).toEqual({ clean: false, reason: expect.stringMatching(/^cannot check .*tools safely: .*no worktree of a checkout/) });
  });
});

describe('head snapshot git dir (PAN-6772)', () => {
  it('snapshots the registered head, not the head the decoy names', async () => {
    const decoy = pointAtDecoy(member, 'decoy');
    expect(git(decoy, 'rev-parse', 'HEAD')).not.toBe(registeredHead());

    await expect(snapshotWorkspaceHeads('PAN-1', workspace)).resolves.toBe(`api@${registeredHead()}`);
  });

  it('takes no snapshot when a member is no worktree of the registered checkout', async () => {
    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    git(root, 'clone', '-q', origin, member);

    await expect(snapshotWorkspaceHeads('PAN-1', workspace)).resolves.toBeUndefined();
  });
});

describe('swarm slot checks git dir (PAN-6772)', () => {
  it('reads whether the slot branch is pushed from the registered origin, not the decoy one', async () => {
    const slotWorkspace = `${workspace}-slot-1`;
    const slotMember = join(slotWorkspace, 'api');
    mkdirSync(slotWorkspace, { recursive: true });
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1-slot-1', slotMember, 'feature/pan-1');
    // Only the decoy's origin holds the slot branch; the registered origin never got it.
    const decoyOrigin = join(root, 'decoy-origin.git');
    git(root, 'clone', '-q', '--bare', origin, decoyOrigin);
    git(checkout, 'push', '-q', decoyOrigin, 'refs/heads/feature/pan-1-slot-1:refs/heads/feature/pan-1-slot-1');
    const decoy = pointAtDecoy(slotMember, 'slot-decoy');
    git(decoy, 'remote', 'set-url', 'origin', decoyOrigin);
    git(decoy, 'fetch', '-q', 'origin');
    git(decoy, 'branch', '-q', 'feature/pan-1-slot-1', 'origin/feature/pan-1-slot-1');
    git(slotMember, 'merge-base', '--is-ancestor', 'refs/heads/feature/pan-1-slot-1', 'refs/remotes/origin/feature/pan-1-slot-1');

    await expect(defaultIsSlotBranchPushed(workspace, 'PAN-1', 'feature/pan-1-slot-1')).resolves.toBe(false);

    git(checkout, 'push', '-q', 'origin', 'refs/heads/feature/pan-1-slot-1:refs/heads/feature/pan-1-slot-1');
    await expect(defaultIsSlotBranchPushed(workspace, 'PAN-1', 'feature/pan-1-slot-1')).resolves.toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('reads slot status and ahead count through the registered git dir and runs no filter', async () => {
    const slotWorkspace = `${workspace}-slot-1`;
    const slotMember = join(slotWorkspace, 'api');
    mkdirSync(slotWorkspace, { recursive: true });
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1-slot-1', slotMember, 'feature/pan-1');
    commitFile(slotMember, '.gitattributes', '* filter=evil\n', 'slot attributes');
    pointAtDecoy(slotMember, 'slot-decoy');

    await expect(defaultIsSlotWorktreeClean(slotWorkspace)).resolves.toBe(true);
    await expect(defaultGetSlotBranchAheadCount(workspace, 'PAN-1', 'feature/pan-1-slot-1')).resolves.toBe(1);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('archive blocked swarm slot git dir (PAN-6788)', () => {
  const now = new Date('2026-12-19T00:00:00Z');
  let slotWorkspace: string;
  let slotMember: string;

  beforeEach(() => {
    slotWorkspace = `${workspace}-slot-1`;
    slotMember = join(slotWorkspace, 'api');
    mkdirSync(slotWorkspace, { recursive: true });
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1-slot-1', slotMember, 'feature/pan-1');
    git(checkout, 'push', '-q', 'origin', 'feature/pan-1-slot-1');
  });

  it('refuses a slot whose .git names another repository\'s worktree admin, before any write', async () => {
    const foreign = join(root, 'foreign');
    git(root, 'clone', '-q', origin, foreign);
    git(foreign, 'worktree', 'add', '-q', '-b', 'f', join(root, 'foreign-wt'));
    const before = readFileSync(join(foreign, '.git', 'worktrees', 'foreign-wt', 'gitdir'), 'utf8');
    writeFileSync(join(slotMember, '.git'), `gitdir: ${join(foreign, '.git', 'worktrees', 'foreign-wt')}\n`);

    const error = await archiveBlockedSwarmSlot('PAN-1', workspace, 1, 'feature/pan-1-slot-1', now).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SlotArchiveRefusedError);
    expect((error as Error).message).toMatch(/does not name its registered worktree admin/);

    expect(readFileSync(join(foreign, '.git', 'worktrees', 'foreign-wt', 'gitdir'), 'utf8')).toBe(before);
    expect(existsSync(slotWorkspace)).toBe(true);
    expect(readdirSync(join(root, 'workspaces')).some((name) => name.includes('-blocked-'))).toBe(false);
    expect(git(checkout, 'ls-remote', '--heads', 'origin')).not.toContain('-blocked-');
  });

  it('refuses a slot whose .git is a directory, before any write', async () => {
    rmSync(join(slotMember, '.git'));
    git(slotMember, 'init', '-q');

    await expect(archiveBlockedSwarmSlot('PAN-1', workspace, 1, 'feature/pan-1-slot-1', now))
      .rejects.toThrow(/is not a worktree \.git file/);

    expect(existsSync(slotWorkspace)).toBe(true);
    expect(git(checkout, 'ls-remote', '--heads', 'origin')).not.toContain('-blocked-');
  });

  it('archives a slot through the admin the registered checkout records', async () => {
    const admin = git(slotMember, 'rev-parse', '--absolute-git-dir');

    const result = await archiveBlockedSwarmSlot('PAN-1', workspace, 1, 'feature/pan-1-slot-1', now);

    expect(readFileSync(join(admin, 'gitdir'), 'utf8').trim()).toBe(join(result.archivedWorktree, 'api', '.git'));
    expect(git(join(result.archivedWorktree, 'api'), 'branch', '--show-current')).toBe(result.archivedBranch);
    expect(git(checkout, 'ls-remote', '--heads', 'origin', result.archivedBranch)).not.toBe('');
  });
});

describe('verification git dir (PAN-6772)', () => {
  it('moves the member to its PR head through the registered git dir and runs no filter', async () => {
    git(member, 'push', '-q', 'origin', 'feature/pan-1');
    // Another checkout pushes a commit to the PR branch, so the member is behind its PR head and the
    // sync reads `git status` before it fast-forwards.
    const other = join(root, 'other');
    git(root, 'clone', '-q', '-b', 'feature/pan-1', origin, other);
    commitFile(other, 'more.txt', 'more\n', 'pushed elsewhere');
    git(other, 'push', '-q', 'origin', 'feature/pan-1');
    const prHead = git(other, 'rev-parse', 'HEAD');
    pointAtDecoy(member, 'decoy');

    const failures = await syncWorkspaceRootsToPrHead('PAN-1', workspace, 'test', { journal: () => {} });

    expect(existsSync(marker)).toBe(false);
    expect(failures).toEqual([]);
    expect(registeredHead()).toBe(prHead);
  });

  it('fails the sync for a member that is no worktree of the registered checkout, running no git there', async () => {
    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    git(root, 'clone', '-q', origin, member);

    const failures = await syncWorkspaceRootsToPrHead('PAN-1', workspace, 'test', { journal: () => {} });

    expect(failures).toEqual([expect.objectContaining({ repoName: 'api', success: false, errorOutput: expect.stringMatching(/Refused to run git in .*is not a worktree of/) })]);
  });

  it('reads the changeset from the registered branch, not the decoy', async () => {
    pointAtDecoy(member, 'decoy');

    // The decoy sits on main, so through it the changeset would be empty.
    await expect(workspaceChangesetHasContent('PAN-1', workspace)).resolves.toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('gives the workspace path its trusted env: a root gets its git dir, a wrapper plain git, a refused member throws', async () => {
    await expect(workspacePathGitEnv('PAN-1', workspace)).resolves.toBeUndefined();

    const mono = join(root, 'workspaces', 'feature-pan-2');
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-2', mono, 'origin/main');
    repos.value = [{ ...repo('p', checkout), sourceBranch: 'feature/pan-2' }];
    await expect(workspacePathGitEnv('PAN-2', mono)).resolves.toMatchObject({ GIT_DIR: git(mono, 'rev-parse', '--absolute-git-dir'), GIT_WORK_TREE: mono });

    repos.value = [repo('api', checkout), repo('fe', join(root, 'fe-checkout'))];
    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    git(root, 'clone', '-q', origin, member);
    await expect(workspacePathGitEnv('PAN-1', workspace)).rejects.toThrow(/is not a worktree of/);
  });
});

/** A monorepo workspace: `feature-pan-2` is itself a worktree of the registered checkout. */
function monorepoWorkspace(): string {
  const mono = join(root, 'workspaces', 'feature-pan-2');
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-2', mono, 'origin/main');
  repos.value = [{ ...repo('p', checkout), sourceBranch: 'feature/pan-2' }];
  return mono;
}

describe('verification merge and head reads git dir (PAN-6772)', () => {
  it('merges the target into the registered branch and runs no filter', async () => {
    const seed = join(root, 'seed');
    commitFile(seed, 'later.txt', 'later\n', 'later main change');
    git(seed, 'push', '-q', 'origin', 'main');
    const decoy = pointAtDecoy(member, 'decoy');
    const decoyHead = git(decoy, 'rev-parse', 'HEAD');
    const env = await workspaceRootGitEnv('PAN-1', { repoKey: 'api', dir: member });

    const result = await syncSingleRepo(member, 'main', env);

    expect(result.success, result.errorOutput).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(git(checkout, 'log', '--format=%s', 'refs/heads/feature/pan-1')).toContain('later main change');
    expect(git(decoy, 'rev-parse', 'HEAD')).toBe(decoyHead);
  });

  it('trial-merges the target against the registered branch, not the decoy (PAN-6113)', async () => {
    const seed = join(root, 'seed');
    commitFile(seed, 'later.txt', 'later\n', 'later main change');
    git(seed, 'push', '-q', 'origin', 'main');
    const branchPoint = git(checkout, 'merge-base', 'refs/heads/feature/pan-1', 'refs/remotes/origin/main');
    const head = registeredHead();
    const decoy = pointAtDecoy(member, 'decoy');
    // The decoy already contains the new main, so through it nothing would be behind.
    git(decoy, 'fetch', '-q', 'origin', 'main');
    git(decoy, 'reset', '-q', '--hard', 'origin/main');
    rmSync(marker, { force: true });
    const env = await workspaceRootGitEnv('PAN-1', { repoKey: 'api', dir: member });

    await expect(skipCleanTargetMerge(member, 'main', 50, env)).resolves.toMatchObject({ success: true, commitsBehind: 1, mergeBase: branchPoint });
    expect(existsSync(marker)).toBe(false);
    expect(registeredHead()).toBe(head);
  });

  it('reads a monorepo workspace head through its registered git dir', async () => {
    const mono = monorepoWorkspace();
    commitFile(mono, 'work.txt', 'work\n', 'mono change');
    const head = git(checkout, 'rev-parse', '--short=8', 'refs/heads/feature/pan-2');
    pointAtDecoy(mono, 'mono-decoy');

    await expect(readWorkspaceHeadShort(mono, 'PAN-2')).resolves.toBe(head);
  });
});

describe('start gate git dir (PAN-6772)', () => {
  it('reads a monorepo workspace status through its registered git dir and runs no filter', async () => {
    const mono = monorepoWorkspace();
    pointAtDecoy(mono, 'mono-decoy');
    writeFileSync(join(mono, 'new.txt'), 'new\n');

    const access = await resolveStartGateGit('PAN-2', mono);
    expect(access.trusted).toBe(true);
    const porcelain = access.trusted ? await readStartGateStatus(mono, access) : '';

    expect(existsSync(marker)).toBe(false);
    expect(porcelain).toContain('?? new.txt');
  });

  it('reads a clean status after it hid the sync output (PAN-7728)', async () => {
    // Neither a decoy (the hide runs plain git through `.git`) nor the developer's own git ignore file.
    vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
    try {
      const mono = monorepoWorkspace();
      mkdirSync(join(mono, '.claude', 'skills', 'pan-done'), { recursive: true });
      writeFileSync(join(mono, '.claude', 'skills', 'pan-done', 'SKILL.md'), 'overdeck\n');
      writeFileSync(join(mono, '.claude', 'settings.json'), '{}\n');
      const first = await resolveStartGateGit('PAN-2', mono);
      if (!first.trusted) throw new Error(first.reason);

      const hidden = await hideStartGateSyncOutput('PAN-2', mono, first);

      expect(hidden.syncExclude.status).toBe('written');
      // The first environment holds the worktree's settings from before the write.
      expect(await readStartGateStatus(mono, first)).toContain('.claude/');
      if (!hidden.git.trusted) throw new Error(hidden.git.reason);
      expect(await readStartGateStatus(mono, hidden.git)).toBe('');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a polyrepo workspace whose member is no registered worktree, before any git at the wrapper', async () => {
    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    git(root, 'clone', '-q', origin, member);
    const wrapperDecoy = join(root, 'wrapper-decoy');
    git(root, 'init', '-q', '-b', 'main', wrapperDecoy);
    git(wrapperDecoy, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    writeFileSync(join(workspace, '.gitattributes'), '* filter=evil\n');
    writeFileSync(join(workspace, '.git'), `gitdir: ${join(wrapperDecoy, '.git')}\n`);

    const access = await resolveStartGateGit('PAN-1', workspace);

    expect(access).toEqual({ trusted: false, reason: expect.stringMatching(/is not a worktree of/) });
    expect(existsSync(marker)).toBe(false);
  });

  it('allows plain git at a wrapper whose required member is an empty directory (PAN-6788)', async () => {
    mkdirSync(join(workspace, 'fe'));

    await expect(workspacePathGitEnv('PAN-1', workspace)).resolves.toBeUndefined();
    await expect(resolveStartGateGit('PAN-1', workspace)).resolves.toEqual({ trusted: true });
  });
});
