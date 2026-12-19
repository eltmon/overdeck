/**
 * PAN-6702: host git in `pan sync-main` and `pan done` runs only through the git dir the project's
 * registered checkout records for the workspace, never through the workspace's `.git` file.
 *
 * Real git: an origin, a registered checkout, and a polyrepo workspace whose `api` member is a
 * worktree of it. The attack replaces the member's `.git` file with one naming a decoy repository
 * whose config defines a clean filter, and a `.gitattributes` in the worktree names that filter. Git
 * run through the `.git` file would run the filter on the host and leave a marker file.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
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
// The test-requirement gate reads the issue body from the tracker; it is not under test here.
vi.mock('../../../src/lib/work/test-requirement-gate.js', () => ({ runTestRequirementCheck: () => Effect.succeed([]) }));
// The PR step's forge call is recorded, never run; `gitlab` skips the follow-up `gh pr ready`.
const createReviewArtifact = vi.hoisted(() => vi.fn());
vi.mock('../../../src/lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/forge.js')>()),
  getForgeAdapter: () => ({ forge: 'gitlab', createReviewArtifact }),
}));
vi.mock('../../../src/lib/overdeck/conversation-pull-requests.js', () => ({ linkCreatedPullRequestToIssueConversations: () => {} }));

const { syncMainIntoWorkspace } = await import('../../../src/lib/cloister/merge-agent.js');
const { runPreflightChecks } = await import('../../../src/lib/work/done-preflight.js');
const { commitPendingIssueArtifacts } = await import('../../../src/lib/overdeck/plan-artifact-commit.js');
const { resolveTrustedWorkspaceRepoRoots } = await import('../../../src/lib/git/trusted-git-env.js');
const { openOrUpdatePullRequests } = await import('../../../src/cli/commands/done.js');

const GIT_ENV_KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;

let root: string;
let origin: string;
let checkout: string;
let workspace: string;
let member: string;
let adminDir: string;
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

/** A decoy repository whose config runs a clean filter that leaves `marker`, and the member pointed at it. */
function pointMemberAtDecoy(): string {
  // A clone tracks the member's files, so a `git status` through it re-hashes them with the filter.
  const decoy = join(root, 'decoy');
  git(root, 'clone', '-q', '-b', 'main', origin, decoy);
  // The member's base commit: same sizes, so status must hash the files to compare them.
  git(decoy, 'checkout', '-q', '-b', 'feature/pan-1', 'HEAD~1');
  git(decoy, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
  writeFileSync(join(member, '.gitattributes'), '* filter=evil\n');
  writeFileSync(join(member, '.git'), `gitdir: ${join(decoy, '.git')}\n`);
  // The attack is real: a plain `git status` in the member runs the filter.
  git(member, 'status', '--porcelain');
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  return decoy;
}

beforeEach(() => {
  saved = Object.fromEntries(GIT_ENV_KEYS.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6702-git-dir-')));
  marker = join(root, 'filter-ran');
  origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = join(root, 'seed');
  git(root, 'clone', '-q', origin, seed);
  commitFile(seed, 'value.txt', 'base\n', 'base');
  git(seed, 'push', '-q', 'origin', 'main');

  checkout = join(root, 'checkout');
  git(root, 'clone', '-q', origin, checkout);
  workspace = join(root, 'workspaces', 'feature-pan-1');
  mkdirSync(workspace, { recursive: true });
  member = join(workspace, 'api');
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1', member, 'origin/main');
  adminDir = git(member, 'rev-parse', '--absolute-git-dir');
  commitFile(member, 'work.txt', 'work\n', 'workspace change');

  // A second required repo makes this a polyrepo workspace; its member is absent, so it has no root.
  repos.value = [repo('api', checkout), repo('fe', join(root, 'fe-checkout'))];

  commitFile(seed, 'value.txt', 'upstream\n', 'upstream change');
  git(seed, 'push', '-q', 'origin', 'main');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const key of GIT_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('pan sync-main git dir (PAN-6702)', () => {
  it('merges main into the registered worktree and runs no filter the workspace .git names', async () => {
    const decoy = pointMemberAtDecoy();
    const decoyHead = git(decoy, 'rev-parse', 'HEAD');

    const result = await syncMainIntoWorkspace(workspace, 'PAN-1');

    expect(result.success, result.reason).toBe(true);
    expect(existsSync(marker)).toBe(false);
    // The workspace branch, read through the registered git dir, now contains main's change.
    expect(git(checkout, 'log', '--format=%s', 'refs/heads/feature/pan-1')).toContain('upstream change');
    expect(git(decoy, 'rev-parse', 'HEAD')).toBe(decoyHead);
  });

  it('refuses a member that is not a worktree of the registered checkout, and leaves it untouched', async () => {
    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    git(root, 'clone', '-q', '-b', 'main', origin, member);
    const head = git(member, 'rev-parse', 'HEAD');

    const result = await syncMainIntoWorkspace(workspace, 'PAN-1');

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/Refused to run git in .*is not a worktree of/);
    expect(git(member, 'rev-parse', 'HEAD')).toBe(head);
  });
});

describe('pan done git dir (PAN-6702)', () => {
  it('resolves each member to the registered worktree entry, and refuses a stray clone', async () => {
    const roots = await resolveTrustedWorkspaceRepoRoots('PAN-1', workspace);
    expect(roots.map((r) => [r.repoKey, r.gitEnv.GIT_DIR, r.gitEnv.GIT_WORK_TREE])).toEqual([['api', adminDir, member]]);

    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    git(root, 'clone', '-q', origin, member);
    await expect(resolveTrustedWorkspaceRepoRoots('PAN-1', workspace)).rejects.toThrow(/is not a worktree of/);
  });

  it('checks uncommitted changes through the registered git dir and runs no filter', async () => {
    pointMemberAtDecoy();
    writeFileSync(join(member, 'new.txt'), 'new\n');

    const failures = await runPreflightChecks(workspace, 'PAN-1');

    expect(existsSync(marker)).toBe(false);
    expect(failures).toContain('  Uncommitted changes in api/:');
    expect(failures).toContain('    ?? new.txt');
  });

  it('commits pending plan artifacts on the registered branch and runs no filter', async () => {
    const roots = await resolveTrustedWorkspaceRepoRoots('PAN-1', workspace);
    const decoy = pointMemberAtDecoy();
    const decoyHead = git(decoy, 'rev-parse', 'HEAD');
    mkdirSync(join(member, '.pan', 'continues'), { recursive: true });
    writeFileSync(join(member, '.pan', 'continues', 'PAN-1.json'), '{}\n');

    await commitPendingIssueArtifacts(member, 'PAN-1', roots);

    expect(existsSync(marker)).toBe(false);
    expect(git(checkout, 'log', '-1', '--format=%s', 'refs/heads/feature/pan-1')).toBe('chore(workspace): plan artifacts for PAN-1');
    expect(git(decoy, 'rev-parse', 'HEAD')).toBe(decoyHead);
  });

  it('opens the PR from the registered branch: through the decoy there is nothing to open', async () => {
    pointMemberAtDecoy();
    createReviewArtifact.mockReset().mockResolvedValue({ forge: 'gitlab', created: true, url: 'https://gitlab.example/mr/1' });

    const opened = await openOrUpdatePullRequests('PAN-1', workspace);

    // The decoy sits on main's base commit, so only the registered branch has commits main lacks.
    expect(opened).toEqual([expect.objectContaining({ repoKey: 'api', created: true })]);
    expect(createReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({
      cwd: member,
      env: expect.objectContaining({ GIT_DIR: adminDir, GIT_WORK_TREE: member }),
    }));
  });
});

describe('polyrepo wrapper with no .git at launch (PAN-6702 review)', () => {
  /** The agent creates `<workspace>/.git` naming a repository whose filter leaves `marker`. */
  function createWrapperDecoy(): string {
    const decoy = join(root, 'wrapper-decoy');
    git(root, 'init', '-q', '-b', 'main', decoy);
    writeFileSync(join(decoy, 'notes.txt'), 'hello\n');
    git(decoy, 'add', 'notes.txt');
    git(decoy, 'commit', '-q', '-m', 'decoy');
    git(decoy, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    writeFileSync(join(workspace, 'notes.txt'), 'hello\n');
    writeFileSync(join(workspace, '.gitattributes'), '* filter=evil\n');
    writeFileSync(join(workspace, '.git'), `gitdir: ${join(decoy, '.git')}\n`);
    git(workspace, 'status', '--porcelain');
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    return decoy;
  }

  it('runs no git at the wrapper in the preflight, and still checks each member', async () => {
    createWrapperDecoy();
    writeFileSync(join(member, 'new.txt'), 'new\n');

    const failures = await runPreflightChecks(workspace, 'PAN-1');

    expect(existsSync(marker)).toBe(false);
    expect(failures).toContain('  Uncommitted changes in api/:');
    expect(failures).toContain('    ?? new.txt');
  });

  it('leaves a wrapper plan home uncommitted instead of running git there', async () => {
    const roots = await resolveTrustedWorkspaceRepoRoots('PAN-1', workspace);
    const decoy = createWrapperDecoy();
    const decoyHead = git(decoy, 'rev-parse', 'HEAD');
    mkdirSync(join(workspace, '.pan', 'continues'), { recursive: true });
    writeFileSync(join(workspace, '.pan', 'continues', 'PAN-1.json'), '{}\n');

    await commitPendingIssueArtifacts(workspace, 'PAN-1', roots);

    expect(existsSync(marker)).toBe(false);
    expect(git(decoy, 'rev-parse', 'HEAD')).toBe(decoyHead);
  });
});

describe('monorepo workspace (PAN-6702)', () => {
  it('syncs a workspace that is itself the worktree, through its registered git dir', async () => {
    const mono = join(root, 'workspaces', 'feature-pan-2');
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-2', mono, 'origin/main');
    repos.value = [{ ...repo('p', checkout), sourceBranch: 'feature/pan-2' }];

    const roots = await resolveTrustedWorkspaceRepoRoots('PAN-2', mono);
    expect(roots.map((r) => [r.dir, r.gitEnv.GIT_DIR])).toEqual([[mono, git(mono, 'rev-parse', '--absolute-git-dir')]]);

    const result = await syncMainIntoWorkspace(mono, 'PAN-2');

    expect(result.success, result.reason).toBe(true);
    expect(git(checkout, 'log', '-1', '--format=%s', 'refs/heads/feature/pan-2')).toBe('upstream change');
  });
});

