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
 */
import { resolve } from 'node:path';

import {
  computeWorkspaceRepoRoots,
  resolveProjectReposForIssue,
  type ResolvedProjectRepo,
  type WorkspaceRepoRoot,
} from '../project-repos.js';
import { trustedGitDir } from '../work/branch-push.js';

/** The git dir of the checkout at `dir`, found from the registered checkout; throws when there is none. */
export type ResolveGitDir = (dir: string, sourceRepoPath: string) => Promise<string>;

const defaultResolveGitDir: ResolveGitDir = (dir, sourceRepoPath) => trustedGitDir(dir, sourceRepoPath);

/** The environment for host git in the repository at `dir`: `process.env` plus `GIT_DIR` and `GIT_WORK_TREE`. */
export async function trustedGitEnv(
  dir: string,
  sourceRepoPath: string,
  resolveGitDir: ResolveGitDir = defaultResolveGitDir,
): Promise<NodeJS.ProcessEnv> {
  return { ...process.env, GIT_DIR: await resolveGitDir(dir, sourceRepoPath), GIT_WORK_TREE: resolve(dir) };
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
