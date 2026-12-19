/**
 * PAN-6735: the merge, approve and merge-train paths run host git in a workspace repository only
 * through the git dir the project's registered checkout records for it (`trustedGitEnv`), never
 * through the repository's `.git` file.
 *
 * Real git: an origin, a registered checkout, and a polyrepo workspace whose `api` member is a
 * worktree of it. The attack replaces the member's `.git` file with one naming a decoy repository
 * whose config defines a clean filter, and a `.gitattributes` in the worktree names that filter. Git
 * run through the `.git` file would run the filter on the host and leave a marker file. Each test
 * fails on code that discovers the repository from the working directory.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedProjectRepo } from '../../../src/lib/project-repos.js';

const repos = vi.hoisted(() => ({ value: [] as ResolvedProjectRepo[] }));
vi.mock('../../../src/lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/project-repos.js')>()),
  resolveProjectReposForIssue: () => repos.value,
}));

const { rebaseFeatureBranch } = await import('../../../src/lib/cloister/merge-rebase.js');
const { isBranchAlreadyRebased } = await import('../../../src/dashboard/server/routes/workspaces/merge-branch-git.js');
const { buildRealReconcileDeps } = await import('../../../src/lib/cloister/merge-train-deps.js');
const { workspaceGitEnvFor, workspaceRootGitEnv } = await import('../../../src/lib/git/trusted-git-env.js');
const { commitPolyrepoWorkspaceGitignoreAsync, initPolyrepoWorkspaceGitAsync } = await import('../../../src/lib/workspace-manager/polyrepo-gitignore.js');
const { resolveIsolationPolicyInput } = await import('../../../src/lib/agent-isolation/policy-input.js');
const { buildIsolationPolicy } = await import('../../../src/lib/agent-isolation/policy.js');
const { doorMemberGit, moveWorkspace } = await import('../../../src/dashboard/server/routes/workspaces/polyrepo-member-update.js');
const { dirtyTreeRefusal } = await import('../../../src/dashboard/server/routes/workspaces/merge-target.js');
const { commitCompletePlanningWorkspaceGit } = await import('../../../src/lib/overdeck/planning-promotion.js');

const GIT_ENV_KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;

let root: string;
let origin: string;
let seed: string;
let checkout: string;
let workspace: string;
let member: string;
let marker: string;
let saved: Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commitFile(dir: string, path: string, content: string, message: string): void {
  writeFileSync(join(dir, path), content);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-q', '-m', message);
}

const repo = (repoKey: string, repoPath: string): ResolvedProjectRepo => ({
  projectKey: 'p', projectPath: root, repoKey, repoPath, forge: 'github',
  sourceBranch: 'feature/pan-1', targetBranch: 'main', mergeOrder: 0, required: true,
});

/**
 * A decoy repository whose config runs a clean filter that leaves `marker`, and `dir` pointed at it.
 * Its `origin` is a second bare repository, so a fetch or push through it reaches no real remote.
 */
function pointAtDecoy(dir: string): { decoy: string; decoyOrigin: string } {
  const decoyOrigin = join(root, 'decoy-origin.git');
  git(root, 'clone', '-q', '--bare', origin, decoyOrigin);
  const decoy = join(root, 'decoy');
  git(root, 'clone', '-q', '-b', 'main', decoyOrigin, decoy);
  // The member's base commit: same sizes, so status must hash the files to compare them.
  git(decoy, 'checkout', '-q', '-b', 'feature/pan-1', 'HEAD~1');
  git(decoy, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
  writeFileSync(join(dir, '.gitattributes'), '* filter=evil\n');
  writeFileSync(join(dir, '.git'), `gitdir: ${join(decoy, '.git')}\n`);
  // The attack is real: a plain `git status` in the directory runs the filter.
  git(dir, 'status', '--porcelain');
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  return { decoy, decoyOrigin };
}

beforeEach(() => {
  saved = Object.fromEntries(GIT_ENV_KEYS.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6735-merge-git-dir-')));
  marker = join(root, 'filter-ran');
  origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  seed = join(root, 'seed');
  git(root, 'clone', '-q', origin, seed);
  commitFile(seed, 'value.txt', 'base\n', 'base');
  git(seed, 'push', '-q', 'origin', 'main');

  checkout = join(root, 'checkout');
  git(root, 'clone', '-q', origin, checkout);
  workspace = join(root, 'workspaces', 'feature-pan-1');
  mkdirSync(workspace, { recursive: true });
  member = join(workspace, 'api');
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1', member, 'origin/main');
  commitFile(member, 'work.txt', 'work\n', 'workspace change');
  git(member, 'push', '-q', 'origin', 'feature/pan-1');

  // A second required repo makes this a polyrepo workspace; its member is absent.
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

/** The subjects on origin's feature branch. */
const originLog = () => git(origin, 'log', '--format=%s', 'refs/heads/feature/pan-1');

describe('server rebase (PAN-6735)', () => {
  it('rebases in place through the registered git dir, pushes to the real origin and runs no filter', async () => {
    const { decoy } = pointAtDecoy(member);
    const decoyHead = git(decoy, 'rev-parse', 'HEAD');

    const result = await Effect.runPromise(rebaseFeatureBranch(member, 'feature/pan-1', 'main', 'PAN-1', { gitEnvFor: workspaceGitEnvFor('PAN-1', 'api') }));

    expect(result.success, result.reason).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(originLog()).toContain('upstream change');
    expect(git(checkout, 'rev-parse', 'refs/heads/feature/pan-1')).toBe(result.newHead);
    expect(git(decoy, 'rev-parse', 'HEAD')).toBe(decoyHead);
  });

  it('rebases an approved head in its own worktree through that worktree\'s git dir, and removes it', async () => {
    const approved = git(checkout, 'rev-parse', 'refs/heads/feature/pan-1');
    pointAtDecoy(member);

    const result = await Effect.runPromise(rebaseFeatureBranch(member, 'feature/pan-1', 'main', 'PAN-1', {
      expectedHead: approved, gitEnvFor: workspaceGitEnvFor('PAN-1', 'api'),
    }));

    expect(result.success, result.reason).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(git(origin, 'rev-parse', 'refs/heads/feature/pan-1')).toBe(result.newHead);
    expect(originLog()).toContain('upstream change');
    // The member's registered branch moved to the rebased commit; the temporary worktree is gone.
    expect(git(checkout, 'rev-parse', 'refs/heads/feature/pan-1')).toBe(result.newHead);
    expect(git(checkout, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  });

  it('refuses a member that is not a worktree of the registered checkout, running no git there', async () => {
    rmSync(member, { recursive: true, force: true });
    git(checkout, 'worktree', 'prune');
    git(root, 'clone', '-q', '-b', 'main', origin, member);
    const head = git(member, 'rev-parse', 'HEAD');

    const error = await Effect.runPromise(Effect.flip(rebaseFeatureBranch(member, 'feature/pan-1', 'main', 'PAN-1', { gitEnvFor: workspaceGitEnvFor('PAN-1', 'api') })));

    expect(error).toMatchObject({ stderr: expect.stringMatching(/Refused to run git in .*is not a worktree of/) });
    expect(git(member, 'rev-parse', 'HEAD')).toBe(head);
  });
});

describe('polyrepo merge door member git (PAN-6735)', () => {
  it('reads the member status and moves the member through its registered git dir, running no filter', async () => {
    pointAtDecoy(member);
    const from = git(checkout, 'rev-parse', 'refs/heads/feature/pan-1');
    git(checkout, 'fetch', '-q', 'origin');
    const target = git(checkout, 'rev-parse', 'refs/remotes/origin/main');
    const memberGit = doorMemberGit(member, await workspaceRootGitEnv('PAN-1', { repoKey: 'api', dir: member }));

    // The registered branch has no uncommitted change but the agent's untracked .gitattributes.
    expect(await dirtyTreeRefusal(memberGit, "api's workspace")).toContain('.gitattributes');
    expect(await moveWorkspace(memberGit, 'api', from, target)).toBeNull();

    expect(existsSync(marker)).toBe(false);
    expect(git(checkout, 'rev-parse', 'refs/heads/feature/pan-1')).toBe(target);
  });
});

describe('merge door branch check (PAN-6735)', () => {
  it('fetches from the real origin through the registered git dir', async () => {
    const { decoyOrigin } = pointAtDecoy(member);
    // The real origin's feature branch contains main; the decoy's does not.
    const rebased = await Effect.runPromise(rebaseFeatureBranch(member, 'feature/pan-1', 'main', 'PAN-1', { gitEnvFor: workspaceGitEnvFor('PAN-1', 'api') }));
    expect(git(decoyOrigin, 'log', '--format=%s', 'refs/heads/feature/pan-1')).not.toContain('upstream change');

    const env = await workspaceRootGitEnv('PAN-1', { repoKey: 'api', dir: member });
    const result = await isBranchAlreadyRebased(member, 'feature/pan-1', 'main', env);

    expect(result).toEqual({ alreadyRebased: true, currentHead: rebased.newHead });
    expect(existsSync(marker)).toBe(false);
  });
});

describe('merge train sibling rebase (PAN-6735)', () => {
  it('rebases and pushes the sibling through its registered git dir and runs no filter', async () => {
    // A monorepo sibling: the workspace is itself the worktree.
    const mono = join(root, 'workspaces', 'feature-pan-2');
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-2', mono, 'main');
    commitFile(mono, 'work2.txt', 'work2\n', 'sibling change');
    git(mono, 'push', '-q', 'origin', 'feature/pan-2');
    repos.value = [{ ...repo('p', checkout), sourceBranch: 'feature/pan-2' }];
    git(mono, 'fetch', '-q', 'origin');
    pointAtDecoy(mono);

    const deps = buildRealReconcileDeps({ workspacePathFor: () => mono, log: () => undefined });
    const result = await deps.rebaseSibling('PAN-2');

    expect(result.status).toBe('clean');
    expect(existsSync(marker)).toBe(false);
    expect(git(origin, 'log', '--format=%s', 'refs/heads/feature/pan-2')).toContain('upstream change');
  });

  it('refuses a polyrepo wrapper, which is no worktree of the registered checkout', async () => {
    git(workspace, 'init', '-q');
    const deps = buildRealReconcileDeps({ workspacePathFor: () => workspace, log: () => undefined });

    await expect(deps.rebaseSibling('PAN-1')).rejects.toThrow(/Refused to run git in/);
  });
});

describe('polyrepo wrapper at workspace creation (PAN-6735)', () => {
  /** The paths an isolated agent launched in the workspace may not write. */
  async function deniedWrites(): Promise<string[]> {
    return buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, workspace, null)).denyWrite;
  }

  it('is a repository before any launch, so the sandbox write-denies the wrapper git dir', async () => {
    // Without a wrapper .git at launch the sandbox leaves the path writable: the agent could create it.
    expect(await deniedWrites()).not.toContain(join(workspace, '.git'));

    expect(await initPolyrepoWorkspaceGitAsync(workspace)).toBe('Initialised the polyrepo workspace git repository');

    expect(git(workspace, 'rev-parse', '--absolute-git-dir')).toBe(join(workspace, '.git'));
    expect(await deniedWrites()).toContain(join(workspace, '.git'));
  });

  it('initialises the wrapper itself even when the process inherited GIT_DIR (PAN-6778)', async () => {
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    Object.assign(process.env, { GIT_DIR: join(checkout, '.git'), GIT_WORK_TREE: checkout });
    try {
      expect(await initPolyrepoWorkspaceGitAsync(workspace)).toBe('Initialised the polyrepo workspace git repository');
    } finally {
      for (const [key, value] of [['GIT_DIR', saved.dir], ['GIT_WORK_TREE', saved.tree]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(git(workspace, 'rev-parse', '--absolute-git-dir')).toBe(join(workspace, '.git'));
  });

  it('commits the wrapper .gitignore in the wrapper even when the process inherited GIT_DIR (PAN-6778)', async () => {
    await initPolyrepoWorkspaceGitAsync(workspace);
    writeFileSync(join(workspace, '.gitignore'), 'api/\nfe/\n');
    const checkoutHead = git(checkout, 'rev-parse', 'HEAD');
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(checkout, '.git');
    try {
      expect(await commitPolyrepoWorkspaceGitignoreAsync(workspace)).toBe('Committed polyrepo workspace .gitignore');
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
    expect(git(workspace, 'log', '-1', '--format=%s')).toBe('chore(workspace): add polyrepo scaffold .gitignore');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(checkoutHead);
  });

  it('leaves an existing wrapper repository alone', async () => {
    git(workspace, 'init', '-q');
    commitFile(workspace, 'notes.txt', 'notes\n', 'wrapper');
    const head = git(workspace, 'rev-parse', 'HEAD');

    expect(await initPolyrepoWorkspaceGitAsync(workspace)).toBeNull();
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
  });
});

describe('planning promotion git (PAN-6735)', () => {
  it('refuses a .git an isolated planning agent made in a pre-worktree metadata directory', async () => {
    // Planning ran before the workspace was created: the directory held only .pan/ until the agent added a .git.
    const planning = join(root, 'workspaces', 'feature-pan-3');
    mkdirSync(join(planning, '.pan', 'specs'), { recursive: true });
    writeFileSync(join(planning, '.pan', 'specs', 'plan.json'), '{}\n');
    const decoy = join(root, 'planning-decoy');
    git(root, 'init', '-q', '-b', 'main', decoy);
    git(decoy, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    writeFileSync(join(planning, '.gitattributes'), '* filter=evil\n');
    writeFileSync(join(planning, '.git'), `gitdir: ${join(decoy, '.git')}\n`);

    await expect(commitCompletePlanningWorkspaceGit(planning, 'PAN-3', null)).rejects.toThrow(/Refused to run git in/);
    expect(existsSync(marker)).toBe(false);
    // The attack is real: the planning commit's `git add .pan/` through that .git runs the filter.
    git(planning, 'add', '.pan/');
    expect(existsSync(marker)).toBe(true);
  });

  it('commits a member\'s spec in the registered member, never where a replaced .git points discovery', async () => {
    await initPolyrepoWorkspaceGitAsync(workspace);
    writeFileSync(join(workspace, '.gitignore'), 'api/\nfe/\n');
    // The agent's repository outside the workspace: its filter would run on `git add .pan/` there.
    const outside = join(root, 'outside');
    git(root, 'init', '-q', '-b', 'main', outside);
    git(outside, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    git(outside, 'config', 'core.worktree', outside);
    writeFileSync(join(outside, '.gitattributes'), '* filter=evil\n');
    mkdirSync(join(outside, '.pan', 'specs'), { recursive: true });
    writeFileSync(join(outside, '.pan', 'specs', 'plan.json'), '{}\n');
    const specPath = join(member, '.pan', 'specs', 'plan.json');
    mkdirSync(join(specPath, '..'), { recursive: true });
    writeFileSync(specPath, '{ "plan": {} }\n');
    writeFileSync(join(member, '.git'), `gitdir: ${join(outside, '.git')}\n`);
    // The attack is real: discovery from the spec's directory answers the outside repository.
    expect(git(join(member, '.pan', 'specs'), 'rev-parse', '--show-toplevel')).toBe(outside);

    await commitCompletePlanningWorkspaceGit(workspace, 'PAN-1', null, undefined, specPath);

    expect(existsSync(marker)).toBe(false);
    expect(git(checkout, 'log', '-1', '--format=%B', 'refs/heads/feature/pan-1')).toMatch(/^Plan-Finalized: /m);
  });

  it('refuses a spec whose .pan/specs is a symlink into an outside repository (PAN-6778)', async () => {
    await initPolyrepoWorkspaceGitAsync(workspace);
    writeFileSync(join(workspace, '.gitignore'), 'api/\nfe/\n');
    // The agent's repository in a directory it may write, with a filter `git add .pan/` there would run.
    const outside = join(root, 'outside');
    git(root, 'init', '-q', '-b', 'main', outside);
    git(outside, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    writeFileSync(join(outside, '.gitattributes'), '* filter=evil\n');
    mkdirSync(join(outside, '.pan', 'specs'), { recursive: true });
    mkdirSync(join(member, '.pan'), { recursive: true });
    symlinkSync(join(outside, '.pan', 'specs'), join(member, '.pan', 'specs'));
    const specPath = join(member, '.pan', 'specs', 'plan.json');
    writeFileSync(specPath, '{ "plan": {} }\n');
    const memberHead = git(checkout, 'rev-parse', 'refs/heads/feature/pan-1');

    await commitCompletePlanningWorkspaceGit(workspace, 'PAN-1', null, undefined, specPath);

    expect(existsSync(marker)).toBe(false);
    expect(git(checkout, 'rev-parse', 'refs/heads/feature/pan-1')).toBe(memberHead);
    // The attack is real: git in the repository the symlink leads to runs the filter.
    git(outside, 'add', '.pan/');
    expect(existsSync(marker)).toBe(true);
  });

  it('commits the plan in a polyrepo wrapper the host initialised, and in no other repository', async () => {
    await initPolyrepoWorkspaceGitAsync(workspace);
    writeFileSync(join(workspace, '.gitignore'), 'api/\nfe/\n');
    mkdirSync(join(workspace, '.pan', 'specs'), { recursive: true });
    writeFileSync(join(workspace, '.pan', 'specs', 'plan.json'), '{}\n');
    const memberHead = git(checkout, 'rev-parse', 'refs/heads/feature/pan-1');

    await commitCompletePlanningWorkspaceGit(workspace, 'PAN-1', null);

    expect(git(workspace, 'log', '-1', '--format=%s')).toBe('chore(plan): complete planning for PAN-1');
    expect(git(workspace, 'ls-files')).toBe('.gitignore\n.pan/specs/plan.json');
    expect(git(checkout, 'rev-parse', 'refs/heads/feature/pan-1')).toBe(memberHead);
  });
});
