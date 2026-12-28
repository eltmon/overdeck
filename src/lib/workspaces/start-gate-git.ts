/**
 * PAN-6772: the git the start gate (`routes/agents/spawn-issue.ts`) runs at an issue workspace before
 * an agent launches: whether the workspace has uncommitted changes, and their diff stat. PAN-7728: `pan
 * start` uses the same trust check before it hides Overdeck's sync output in an existing workspace.
 *
 * Host git at the workspace runs only where Overdeck trusts the git dir (`workspacePathGitEnv`): the
 * git dir the registered checkout records for a workspace that is a repository root, or plain git at
 * a polyrepo wrapper whose present members all resolve to worktrees of their registered checkouts
 * (an absent member is allowed, PAN-6788). Any other
 * workspace is refused, and the gate then runs no git there: an isolated agent may have pointed a
 * member's `.git`, or made the wrapper's, at a repository whose config runs a clean filter.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { workspacePathGitEnv } from '../git/trusted-git-env.js';
import { ensureWorkspaceSyncExclude, type WorkspaceSyncExcludeResult } from '../workspace-manager/sync-exclude.js';

const execAsync = promisify(exec);

/** How the start gate may run git at the workspace. */
export type StartGateGit =
  | { readonly trusted: true; readonly env?: NodeJS.ProcessEnv }
  | { readonly trusted: false; readonly reason: string };

/** Resolve the start gate's git access to `workspacePath`; never throws. */
export async function resolveStartGateGit(issueId: string, workspacePath: string): Promise<StartGateGit> {
  try {
    const env = await workspacePathGitEnv(issueId, workspacePath);
    return env ? { trusted: true, env } : { trusted: true };
  } catch (err) {
    return { trusted: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * PAN-5395: hide single-repo .claude/ sync output (worktree exclude) so workspaces made before the fix start.
 *
 * PAN-7728: the returned `git` is the one to read the workspace with afterwards. A pinned environment
 * holds a copy of the worktree's `core.excludesFile`, so it is resolved again after a write. The writer
 * never gets that environment: git config writes are wrong under it (see `host-git-dir.ts`).
 */
export async function hideStartGateSyncOutput(
  issueId: string,
  workspacePath: string,
  git: Extract<StartGateGit, { trusted: true }>,
): Promise<{ git: StartGateGit; syncExclude: WorkspaceSyncExcludeResult }> {
  const syncExclude = await ensureWorkspaceSyncExclude(workspacePath);
  return { git: syncExclude.status === 'written' ? await resolveStartGateGit(issueId, workspacePath) : git, syncExclude };
}

function options(workspacePath: string, git: Extract<StartGateGit, { trusted: true }>) {
  return { cwd: workspacePath, encoding: 'utf-8' as const, ...(git.env ? { env: git.env } : {}) };
}

/** `git status --porcelain --untracked-files=all` at the workspace; throws when git fails. */
export async function readStartGateStatus(workspacePath: string, git: Extract<StartGateGit, { trusted: true }>): Promise<string> {
  return (await execAsync('git status --porcelain --untracked-files=all', options(workspacePath, git))).stdout;
}

/** `git diff HEAD --stat` at the workspace; empty when git fails. */
export async function readStartGateDiffStat(workspacePath: string, git: Extract<StartGateGit, { trusted: true }>): Promise<string> {
  return (await execAsync('git diff HEAD --stat', options(workspacePath, git)).catch(() => ({ stdout: '' }))).stdout;
}
