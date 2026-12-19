/**
 * PAN-6702: host git in an issue workspace runs through the git dir the project's registered
 * checkout records for it, never through the workspace's `.git` file.
 *
 * An isolated agent can write its workspace. In a polyrepo workspace it can rename a repository
 * directory and leave a new `<repo>/.git` there that names a git dir of its own. Host git that
 * discovers its repository from the working directory would then read that repository's config:
 * a `filter.<x>.clean` or `diff.<x>.textconv` command runs on the host as soon as a `.gitattributes`
 * in the worktree names it, and `origin` or `core.sshCommand` redirect a push. So host git that
 * runs in a workspace repository sets `GIT_DIR` to the git dir `trustedGitDir` finds from the
 * registered checkout (write-denied files only) and `GIT_WORK_TREE` to the repository. The rest of
 * `process.env` is kept, so the dashboard's `GIT_CONFIG_*` guard (`git-repo-exec-guard.ts`) still
 * applies. A repository that is not a worktree of the registered checkout is refused: there is no
 * fallback to discovery from the working directory.
 *
 * PAN-6747: `GIT_DIR` does not reach a repository nested in the workspace repository, so one the
 * registered checkout does not have is refused too, and the submodule guard is always added.
 *
 * PAN-6860: the worktree record is not trusted to add settings either. `GIT_COMMON_DIR` names a folder
 * Overdeck makes (`host-git-dir.ts`), so git never opens the record's `config.worktree`, and the whole
 * exec guard is in the environment, so hooks are off in a `pan` command run in a terminal too.
 *
 * PAN-6847: a merge or rebase opens a submodule's repository when both sides moved its pointer, and
 * git fetches the commits it lacks from the promisor remote that repository's config names, with the
 * upload-pack command it names. `GIT_NO_LAZY_FETCH=1` turns such fetches off (git 2.39.4, 2.43.4,
 * 2.44.1, 2.45.0 and later; older git ignores it). It would also stop git from fetching the missing
 * files of a registered checkout that is itself a partial clone, so one that is keeps its fetches
 * unless a merge or rebase could open a submodule's repository (`couldOpenSubmodule`).
 */
import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import {
  computeWorkspaceRepoRoots,
  resolveProjectReposForIssue,
  type ResolvedProjectRepo,
  type WorkspaceRepoRoot,
} from '../project-repos.js';
import { trustedGitDir } from '../work/branch-push.js';
import { pinnedGitEnv } from './host-git-dir.js';
import { assertNoUntrustedNestedRepository, NestedRepositoryError, type NestedRepoGit } from './nested-repositories.js';

const execFileAsync = promisify(execFile);
/** A listing of every index entry outgrows the 1 MiB default in a large repository. */
const INDEX_LIST_MAX_BUFFER = 256 * 1024 * 1024;

/** The git dir of the checkout at `dir`, found from the registered checkout; throws when there is none. */
export type ResolveGitDir = (dir: string, sourceRepoPath: string) => Promise<string>;

const defaultResolveGitDir: ResolveGitDir = (dir, sourceRepoPath) => trustedGitDir(dir, sourceRepoPath);

/** Whether the config of the registered checkout names a promisor remote: git fetches its missing objects on demand. */
async function isPartialClone(sourceGit: NestedRepoGit): Promise<boolean> {
  // `git config` exits 1 when no key matches.
  return sourceGit(['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$']).then(() => true, () => false);
}

/**
 * Whether a merge or rebase could open a submodule's repository although no gitlink in the index has
 * one at its path. Git falls back to `<git dir>/modules/<name>`, which the agent can write, and a
 * rebase replays commits that moved a submodule the branch has since deleted. So this looks for that
 * directory, and for a gitlink change in the commits the registered checkout's HEAD does not have.
 * A failed read counts as yes.
 */
async function couldOpenSubmodule(gitDir: string, git: NestedRepoGit, sourceGit: NestedRepoGit): Promise<boolean> {
  const hasModules = await lstat(join(gitDir, 'modules')).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
  if (hasModules) return true;
  try {
    const base = (await sourceGit(['rev-parse', '--verify', 'HEAD'])).trim();
    // The flag outranks `ignore = all` in .gitmodules, which would hide the change.
    const changes = await git(['log', '-m', '--raw', '--no-renames', '--ignore-submodules=dirty', '--format=', 'HEAD', '--not', base]);
    return /^:(?:160000 \d{6}|\d{6} 160000) /m.test(changes);
  } catch {
    return true;
  }
}

/**
 * The environment for host git in the repository at `dir`: `process.env` with the exec guard, `GIT_DIR` and
 * `GIT_WORK_TREE`; for a linked worktree also `GIT_COMMON_DIR` and the harmless settings of its record. A
 * full clone gets `GIT_NO_LAZY_FETCH`, a partial clone only when git could open a submodule. Throws `NestedRepositoryError` when the repository holds a nested
 * one the registered checkout does not have.
 */
export async function trustedGitEnv(
  dir: string,
  sourceRepoPath: string,
  resolveGitDir: ResolveGitDir = defaultResolveGitDir,
): Promise<NodeJS.ProcessEnv> {
  const gitDir = await resolveGitDir(dir, sourceRepoPath);
  const run = async (args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) =>
    (await execFileAsync('git', [...args], { ...options, encoding: 'utf8', maxBuffer: INDEX_LIST_MAX_BUFFER })).stdout;
  const sourceGit: NestedRepoGit = (args) => run(args, { cwd: sourceRepoPath });
  const commonDir = await real((await sourceGit(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
  const env = await pinnedGitEnv({ gitDir, commonDir, workTree: resolve(dir) });
  const workspaceGit: NestedRepoGit = (args) => run(args, { cwd: dir, env });
  const nested = await assertNoUntrustedNestedRepository(dir, workspaceGit, sourceGit);
  if (nested || !(await isPartialClone(sourceGit)) || await couldOpenSubmodule(gitDir, workspaceGit, sourceGit)) env.GIT_NO_LAZY_FETCH = '1';
  return env;
}

/** A workspace repository root with the environment host git must run it with. */
export interface TrustedWorkspaceRepoRoot extends WorkspaceRepoRoot {
  gitEnv: NodeJS.ProcessEnv;
}

/** The registered checkout of `repoKey`'s repository (the first repository when no key matches). */
function registeredCheckout(repos: readonly ResolvedProjectRepo[], repoKey: string): string {
  return (repos.find((repo) => repo.repoKey === repoKey) ?? repos[0]!).repoPath;
}

/**
 * The trusted git environment of one repository root of `issueId`'s workspace. Throws, naming the
 * repository, when the issue's project is not registered or the root is not a worktree of its
 * registered checkout.
 */
export async function workspaceRootGitEnv(
  issueId: string,
  root: Pick<WorkspaceRepoRoot, 'repoKey' | 'dir'>,
  resolveGitDir: ResolveGitDir = defaultResolveGitDir,
): Promise<NodeJS.ProcessEnv> {
  const repos = resolveProjectReposForIssue(issueId);
  try {
    if (!repos || repos.length === 0) throw new Error(`no registered project for ${issueId}`);
    return await trustedGitEnv(root.dir, registeredCheckout(repos, root.repoKey), resolveGitDir);
  } catch (error) {
    throw new Error(`Refused to run git in ${root.dir}: ${(error as Error).message}. Overdeck runs host git in a workspace only through the git dir the project's registered checkout records for it.`);
  }
}

/** PAN-6735: the trusted git environment of a worktree `dir` of one workspace repository. */
export type GitEnvFor = (dir: string) => Promise<NodeJS.ProcessEnv>;

/**
 * PAN-6735: resolves the trusted git environment of any worktree of `issueId`'s repository `repoKey`
 * (the project's first repository when no key matches): the workspace root, or a worktree the server
 * adds beside it (the merge rebase's temporary one). Throws like `workspaceRootGitEnv`.
 */
export function workspaceGitEnvFor(issueId: string, repoKey = ''): GitEnvFor {
  return (dir) => workspaceRootGitEnv(issueId, { repoKey, dir });
}

/** The repository roots of `issueId`'s workspace at `workspacePath`, each with its trusted git environment. */
export async function resolveTrustedWorkspaceRepoRoots(
  issueId: string,
  workspacePath: string,
  resolveGitDir: ResolveGitDir = defaultResolveGitDir,
): Promise<TrustedWorkspaceRepoRoot[]> {
  const roots = computeWorkspaceRepoRoots(resolveProjectReposForIssue(issueId), issueId, workspacePath);
  const trusted: TrustedWorkspaceRepoRoot[] = [];
  for (const root of roots) trusted.push({ ...root, gitEnv: await workspaceRootGitEnv(issueId, root, resolveGitDir) });
  return trusted;
}

async function real(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

/** How host git may run in a directory a workspace operation names indirectly. */
export type WorkspaceDirGit =
  | { readonly run: true; readonly env?: NodeJS.ProcessEnv }
  | { readonly run: false; readonly reason: string };

/**
 * How host git may run in `dir`, a checkout a workspace operation names indirectly (the plan home,
 * `resolvePlanHome`). A repository root runs with its trusted environment, and a directory outside
 * the workspace with plain git. The workspace directory itself, when it is no root (a polyrepo
 * wrapper), runs no git: the sandbox write-denies its `.git` only when one existed at launch, so the
 * agent may have created it. Any other directory inside the workspace is refused.
 */
export async function gitEnvForWorkspaceDir(
  dir: string,
  workspacePath: string,
  roots: ReadonlyArray<{ readonly dir: string; readonly gitEnv: NodeJS.ProcessEnv }>,
): Promise<WorkspaceDirGit> {
  const target = await real(dir);
  for (const root of roots) if ((await real(root.dir)) === target) return { run: true, env: root.gitEnv };
  const top = await real(workspacePath);
  if (target === top) {
    return { run: false, reason: `${dir} is a polyrepo workspace wrapper, whose .git the agent may have created` };
  }
  const inside = relative(top, target);
  if (inside === '..' || inside.startsWith(`..${sep}`)) return { run: true };
  throw new Error(`Refused to run git in ${dir}: it is inside the workspace but is no repository root the project registers.`);
}

/**
 * PAN-6772: the trusted git environment of `dir`, a worktree of any repository `issueId`'s project
 * registers: a repository root, a `.swarm` worktree, or a slot worktree beside the workspace. Throws,
 * naming `dir`, when it is a worktree of none (a repository the agent made, or a decoy `.git`).
 */
export async function registeredWorktreeGitEnv(
  issueId: string,
  dir: string,
  resolveGitDir: ResolveGitDir = defaultResolveGitDir,
): Promise<NodeJS.ProcessEnv> {
  for (const repo of resolveProjectReposForIssue(issueId) ?? []) {
    try {
      return await trustedGitEnv(dir, repo.repoPath, resolveGitDir);
    } catch (error) {
      if (error instanceof NestedRepositoryError) throw new Error(`Refused to run git in ${dir}: ${error.message}.`);
      // Not a worktree of this repository: try the next one.
    }
  }
  throw new Error(`Refused to run git in ${dir}: it is no worktree of a checkout the project of ${issueId} registers.`);
}

/**
 * PAN-6772: the git environment for `workspacePath` itself (the start gate's status read, the
 * verification check-run head): its trusted environment when the workspace is a repository root,
 * or undefined (plain git) at a polyrepo wrapper once every member present resolves to a worktree
 * of its registered checkout. A required repository with no member checkout is allowed
 * (PAN-6788): it runs no git, and a workspace holds only the members its issue uses, so a project
 * often lists more repositories than a workspace holds, the rule planning completion applies
 * (`resolvePlanningWorkspaceGit`, PAN-6735): Overdeck then made the workspace and initialised the
 * wrapper before any launch, so the sandbox write-denies its git dir. Throws, naming the
 * repository, when any root is refused.
 */
export async function workspacePathGitEnv(
  issueId: string,
  workspacePath: string,
  resolveGitDir: ResolveGitDir = defaultResolveGitDir,
): Promise<NodeJS.ProcessEnv | undefined> {
  const roots = await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath, resolveGitDir);
  const top = await real(workspacePath);
  for (const root of roots) if ((await real(root.dir)) === top) return root.gitEnv;
  return undefined;
}
