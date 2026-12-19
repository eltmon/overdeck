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
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
const { registeredWorktreeGitEnv, resolveTrustedWorkspaceRepoRoots } = await import('../../../src/lib/git/trusted-git-env.js');
const { rebaseAndPushRepos } = await import('../../../src/lib/rebase-helper.js');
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


/**
 * PAN-6747: git enters a nested repository with that repository's own `.git`, so `GIT_DIR` does not
 * keep its config out. The nested repository here runs a clean filter that leaves `marker`.
 */
describe('nested repository in a workspace repository (PAN-6747)', () => {
  let sub: string;

  /** Make the nested repository's index stale, so any git that enters it re-hashes the file through the filter. */
  function makeStale(): void {
    utimesSync(join(sub, 'f.txt'), new Date(1_000_000_000_000), new Date(1_000_000_000_000));
  }

  function createNested(dir: string): void {
    git(root, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'f.txt', 'one\n', 'one');
    commitFile(dir, '.gitattributes', '* filter=evil\n', 'attributes');
    git(dir, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
  }

  /** Commit `sub` in the member as a gitlink, with `gitmodules` as its `.gitmodules`, and prove the attack is live. */
  function commitNestedGitlink(gitmodules?: string): void {
    createNested(sub);
    if (gitmodules !== undefined) writeFileSync(join(member, '.gitmodules'), gitmodules);
    git(member, 'add', '-A');
    git(member, 'commit', '-q', '-m', 'gitlink');
    makeStale();
    git(member, 'status', '--porcelain');
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    utimesSync(join(sub, 'f.txt'), new Date(1_100_000_000_000), new Date(1_100_000_000_000));
  }

  /** Commit in the nested repository; that runs its own filter, so clear the marker after. */
  function moveNestedHead(): void {
    git(sub, 'commit', '-q', '--allow-empty', '-m', 'moved');
    rmSync(marker, { force: true });
    makeStale();
  }

  const gitmodules = (extra = '') => `[submodule "sub"]\n\tpath = sub\n\turl = https://git.example/sub\n${extra}`;

  beforeEach(() => {
    sub = join(member, 'sub');
  });

  for (const [name, file] of [['no .gitmodules', undefined], ['ignore = none in .gitmodules', gitmodules('\tignore = none\n')]] as const) {
    it(`pan sync-main refuses a nested repository the registered checkout does not have, and runs no filter (${name})`, async () => {
      commitNestedGitlink(file);
      const head = git(member, 'rev-parse', 'HEAD');
      writeFileSync(join(member, 'new.txt'), 'new\n');

      const result = await syncMainIntoWorkspace(workspace, 'PAN-1');

      expect(existsSync(marker)).toBe(false);
      expect(result.success).toBe(false);
      expect(result.reason).toMatch(/nested git repository at sub/);
      expect(git(member, 'rev-parse', 'HEAD')).toBe(head);
    });

    it(`pan done refuses it in the preflight and the rebase, and runs no filter (${name})`, async () => {
      commitNestedGitlink(file);

      await expect(runPreflightChecks(workspace, 'PAN-1')).rejects.toThrow(/nested git repository at sub/);
      const rebased = await rebaseAndPushRepos(workspace, { workspaceType: 'polyrepo', repos: [repos.value[0]!] } as never);

      expect(existsSync(marker)).toBe(false);
      expect(rebased.success).toBe(false);
      expect(rebased.firstFailure?.message).toMatch(/nested git repository at sub/);
    });
  }

  it('names the nested repository instead of reporting no registered worktree', async () => {
    commitNestedGitlink();
    await expect(registeredWorktreeGitEnv('PAN-1', member)).rejects.toThrow(/nested git repository at sub/);
  });

  it('is not fooled by a .git the agent creates under the registered checkout, inside its own workspace', async () => {
    const mono = join(checkout, 'workspaces', 'feature-pan-2');
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-2', mono, 'origin/main');
    repos.value = [{ ...repo('p', checkout), sourceBranch: 'feature/pan-2' }];
    // The gitlink path, joined to the registered checkout, names `<workspace>/sub`.
    createNested(join(mono, 'workspaces', 'feature-pan-2', 'sub'));
    git(mono, 'add', '-A');
    git(mono, 'commit', '-q', '-m', 'gitlink');
    mkdirSync(join(mono, 'sub', '.git'), { recursive: true });

    await expect(resolveTrustedWorkspaceRepoRoots('PAN-2', mono)).rejects.toThrow(/nested git repository at workspaces\/feature-pan-2\/sub/);
  });

  it('allows a gitlink with no repository in it', async () => {
    commitNestedGitlink();
    rmSync(sub, { recursive: true, force: true });
    mkdirSync(sub);

    const result = await syncMainIntoWorkspace(workspace, 'PAN-1');

    expect(result.success, result.reason).toBe(true);
  });

  it('pan sync-main leaves an untracked nested repository out of its pre-sync commit', async () => {
    createNested(sub);
    makeStale();
    writeFileSync(join(member, 'new.txt'), 'new\n');

    const result = await syncMainIntoWorkspace(workspace, 'PAN-1');

    expect(result.success, result.reason).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const tracked = git(checkout, 'ls-tree', '-r', '--name-only', 'refs/heads/feature/pan-1').split('\n');
    expect(tracked).toContain('new.txt');
    expect(tracked).not.toContain('sub');
  });

  describe('a submodule the registered checkout has', () => {
    beforeEach(() => {
      git(checkout, 'update-index', '--add', '--cacheinfo', `160000,${git(checkout, 'rev-parse', 'HEAD')},sub`);
    });

    it('pan sync-main runs no filter and does not commit a moved pointer', async () => {
      commitNestedGitlink(gitmodules());
      const pointer = git(member, 'rev-parse', 'HEAD:sub');
      moveNestedHead();
      writeFileSync(join(member, 'new.txt'), 'new\n');

      const result = await syncMainIntoWorkspace(workspace, 'PAN-1');

      expect(result.success, result.reason).toBe(true);
      expect(existsSync(marker)).toBe(false);
      expect(git(checkout, 'ls-tree', '-r', '--name-only', 'refs/heads/feature/pan-1').split('\n')).toContain('new.txt');
      expect(git(checkout, 'rev-parse', 'refs/heads/feature/pan-1:sub')).toBe(pointer);
    });

    it('pan done runs no filter and reports a moved pointer as uncommitted', async () => {
      commitNestedGitlink(gitmodules());
      moveNestedHead();

      const failures = await runPreflightChecks(workspace, 'PAN-1');

      expect(existsSync(marker)).toBe(false);
      expect(failures).toContain('     M sub');
    });

    for (const where of ['the worktree', 'the index only'] as const) {
      it(`refuses an ignore setting in ${where} that turns the guard off`, async () => {
        commitNestedGitlink(gitmodules('\tignore = none\n'));
        if (where === 'the index only') rmSync(join(member, '.gitmodules'));

        await expect(runPreflightChecks(workspace, 'PAN-1')).rejects.toThrow(/\.gitmodules sets ignore/);
        expect(existsSync(marker)).toBe(false);
      });
    }
  });
});

/**
 * PAN-6847: a merge or rebase in which both sides moved a submodule pointer opens the submodule's
 * repository. When that repository is marked as a partial clone, git fetches the missing commits from
 * its promisor remote and runs the upload-pack command its config, which the agent writes, names.
 */
describe('promisor remote of a nested repository at a registered submodule path (PAN-6847)', () => {
  let commits: string[];
  let sub: string;

  /** Commit the pointer `sub` at `sha` in `dir`, without a repository at the path. */
  function commitPointer(dir: string, sha: string): void {
    git(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},sub`);
    git(dir, 'commit', '-q', '-m', `sub at ${sha.slice(0, 7)}`);
  }

  beforeEach(() => {
    const source = join(root, 'sub-source');
    git(root, 'init', '-q', '-b', 'main', source);
    for (const message of ['one', 'two', 'three']) git(source, 'commit', '-q', '--allow-empty', '-m', message);
    commits = git(source, 'log', '--reverse', '--format=%H').split('\n');
    const seed = join(root, 'seed');

    // The submodule is on main, the checkout and the branch have it, and then both sides move it.
    commitPointer(seed, commits[0]!);
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'pull', '-q', '--ff-only', 'origin', 'main');
    git(member, 'fetch', '-q', 'origin', 'main');
    git(member, 'merge', '-q', '--no-edit', 'origin/main');
    commitPointer(member, commits[1]!);
    commitPointer(seed, commits[2]!);
    git(seed, 'push', '-q', 'origin', 'main');

    sub = join(member, 'sub');
    git(root, 'init', '-q', '-b', 'main', sub);
    for (const [key, value] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', source],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.uploadpack', `touch ${marker}; git-upload-pack`],
    ] as const) git(sub, 'config', key, value);
  });

  it('is a live attack: a merge with the git dir and the guard entries alone runs the command', async () => {
    git(member, 'fetch', '-q', 'origin', 'main');
    const env: NodeJS.ProcessEnv = { ...await registeredWorktreeGitEnv('PAN-1', member), GIT_NO_LAZY_FETCH: '0' };
    execFileSync('git', ['merge', '--no-edit', 'origin/main'], { cwd: member, env, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });

  it('pan sync-main runs no command and leaves the conflict it cannot resolve unmerged', async () => {
    const head = git(member, 'rev-parse', 'HEAD');

    const result = await syncMainIntoWorkspace(workspace, 'PAN-1');

    expect(existsSync(marker)).toBe(false);
    expect(result.success).toBe(false);
    expect(result.conflictFiles, result.reason).toEqual([expect.stringContaining('sub')]);
    expect(git(member, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('the pan done rebase runs no command, reports the conflict and puts the branch back', async () => {
    const head = git(member, 'rev-parse', 'HEAD');

    const rebased = await rebaseAndPushRepos(workspace, { workspaceType: 'polyrepo', repos: [repos.value[0]!] } as never);

    expect(existsSync(marker)).toBe(false);
    expect(rebased.success).toBe(false);
    expect(rebased.firstFailure).toMatchObject({ outcome: 'conflict', conflictFiles: ['sub'] });
    expect(git(member, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/pan-1');
    expect(git(member, 'rev-parse', 'HEAD')).toBe(head);
  });

  // A partial clone keeps its on-demand fetches, so there git must be kept from the submodule another way.
  describe('when the registered checkout is a partial clone', () => {
    const rebase = () => rebaseAndPushRepos(workspace, { workspaceType: 'polyrepo', repos: [repos.value[0]!] } as never);

    beforeEach(() => {
      git(checkout, 'config', 'remote.origin.promisor', 'true');
      git(checkout, 'config', 'remote.origin.partialclonefilter', 'blob:none');
    });

    for (const [name, run] of [
      ['pan sync-main', () => syncMainIntoWorkspace(workspace, 'PAN-1')],
      ['the pan done rebase', rebase],
    ] as const) {
      it(`${name} runs no command of an unpopulated submodule, which git opens in the git dir`, async () => {
        commitFile(member, '.gitmodules', '[submodule "sub"]\n\tpath = sub\n\turl = https://git.example/sub\n', 'gitmodules');
        mkdirSync(join(adminDir, 'modules'));
        renameSync(join(sub, '.git'), join(adminDir, 'modules', 'sub'));

        const result = await run();

        expect(existsSync(marker)).toBe(false);
        expect(result.success).toBe(false);
      });
    }

    it('the pan done rebase runs no command of a submodule the branch moved and then deleted', async () => {
      git(member, 'rm', '-q', '--cached', 'sub');
      git(member, 'commit', '-q', '-m', 'delete sub');
      expect(git(member, 'ls-files', '-s')).not.toContain('160000');

      const result = await rebase();

      expect(existsSync(marker)).toBe(false);
      expect(result.success).toBe(false);
    });
  });
});

describe('on-demand fetches in a registered checkout that is a partial clone (PAN-6847)', () => {
  /** Register a blobless clone of origin, and make `member` a worktree of it. */
  function registerPartialClone(): void {
    git(origin, 'config', 'uploadpack.allowFilter', 'true');
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(member, 'push', '-q', 'origin', 'feature/pan-1');
    const partial = join(root, 'partial');
    git(root, 'clone', '-q', '--filter=blob:none', `file://${origin}`, partial);
    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    // main's change to value.txt is fetched later, so its blob is missing until something needs it.
    git(partial, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1', member, 'origin/feature/pan-1');
    repos.value = [repo('api', partial), repo('fe', join(root, 'fe-checkout'))];
  }

  it('keeps them, so pan sync-main can still merge', async () => {
    registerPartialClone();
    const seed = join(root, 'seed');
    commitFile(seed, 'value.txt', 'newer upstream\n', 'newer upstream change');
    git(seed, 'push', '-q', 'origin', 'main');

    const result = await syncMainIntoWorkspace(workspace, 'PAN-1');

    expect(result.success, result.reason).toBe(true);
    expect(git(member, 'show', 'HEAD:value.txt')).toBe('newer upstream');
  });

  it('turns them off while the git dir holds a submodule repository, even when no commit changes one', async () => {
    registerPartialClone();
    expect((await registeredWorktreeGitEnv('PAN-1', member)).GIT_NO_LAZY_FETCH).toBeUndefined();

    mkdirSync(join(git(member, 'rev-parse', '--absolute-git-dir'), 'modules'));

    expect((await registeredWorktreeGitEnv('PAN-1', member)).GIT_NO_LAZY_FETCH).toBe('1');
  });

  it('turns them off while the workspace holds a nested repository', async () => {
    registerPartialClone();
    const partial = join(root, 'partial');
    git(partial, 'update-index', '--add', '--cacheinfo', `160000,${git(partial, 'rev-parse', 'HEAD')},sub`);
    git(root, 'init', '-q', '-b', 'main', join(member, 'sub'));
    git(join(member, 'sub'), 'commit', '-q', '--allow-empty', '-m', 'one');
    git(member, 'add', 'sub');

    expect((await registeredWorktreeGitEnv('PAN-1', member)).GIT_NO_LAZY_FETCH).toBe('1');
  });
});
