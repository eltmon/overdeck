import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { DeftLiftError, withDeftInstallLifted } from '../deft/lift.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { resolveWorkspaceRepoRoots, type WorkspaceRepoRoot } from '../project-repos.js';
import { targetRefOf } from '../projects/stays-local.js';
import { isKeyedRoot, layoutOfRoot } from '../workspace-root-layout.js';

const execFileAsync = promisify(execFile);

export interface SyncMainRepoResult {
  repoKey: string;
  success: boolean;
  alreadyUpToDate?: boolean;
  commitCount?: number;
  changedFiles?: string[];
  conflictFiles?: string[];
  reason?: string;
  skipped?: boolean;
}

export interface SyncMainResult {
  success: boolean;
  alreadyUpToDate?: boolean;
  commitCount?: number;
  changedFiles?: string[];
  conflictFiles?: string[];
  reason?: string;
  repos?: SyncMainRepoResult[];
}

type SyncRepo = (
  repoDir: string,
  issueId: string,
  targetBranch: string,
  signal: AbortSignal | undefined,
  gitEnv: NodeJS.ProcessEnv,
) => Promise<Omit<SyncMainRepoResult, 'repoKey' | 'skipped'>>;

type LogActivity = (action: string, details: string, issueId: string) => void;

/** PAN-6702: the trusted git environment of a workspace repository root (`workspaceRootGitEnv`). */
type ResolveRootGitEnv = (issueId: string, root: WorkspaceRepoRoot) => Promise<NodeJS.ProcessEnv>;

/** PAN-6944: the branch checked out in `dir` ('' when HEAD is detached). */
type ReadBranch = (dir: string, gitEnv: NodeJS.ProcessEnv) => Promise<string>;

const readCurrentBranch: ReadBranch = async (dir, gitEnv) =>
  (await execFileAsync('git', ['branch', '--show-current'], { cwd: dir, env: gitEnv, encoding: 'utf8', timeout: 10_000 })).stdout.trim();

/**
 * PAN-6944: before any member is synced, every member must be on its own source branch.
 * A member on another branch (or detached) is refused, never switched, so no member is
 * merged into while another one would be refused. Returns the refusal, or null.
 */
async function memberBranchRefusal(
  issueId: string,
  roots: readonly WorkspaceRepoRoot[],
  resolveGitEnv: ResolveRootGitEnv,
  readBranch: ReadBranch,
): Promise<{ repoKey: string; reason: string } | null> {
  for (const root of roots) {
    if (layoutOfRoot(root) !== 'members') continue;
    try {
      const current = await readBranch(root.dir, await resolveGitEnv(issueId, root));
      if (current !== root.sourceBranch) {
        return {
          repoKey: root.repoKey,
          reason: `[${root.repoKey}] ${root.dir} is on ${current ? `branch ${current}` : 'a detached HEAD'}, not ${root.sourceBranch}; `
            + `switch it back yourself, then re-run sync-main. Overdeck never switches a member's branch.`,
        };
      }
    } catch (error) {
      return { repoKey: root.repoKey, reason: `[${root.repoKey}] ${(error as Error).message}` };
    }
  }
  return null;
}

export async function syncMainAcrossWorkspaceRepos(
  projectPath: string,
  issueId: string,
  signal: AbortSignal | undefined,
  syncRepo: SyncRepo,
  logActivity: LogActivity,
  resolveGitEnv: ResolveRootGitEnv = (id, root) => workspaceRootGitEnv(id, root),
  readBranch: ReadBranch = readCurrentBranch,
): Promise<SyncMainResult> {
  console.log(`[sync-main] Starting sync of main into workspace for ${issueId}`);
  logActivity('sync_main_start', `Starting sync for ${issueId}`, issueId);

  const roots = resolveWorkspaceRepoRoots(issueId, projectPath);
  const repos: SyncMainRepoResult[] = [];
  let failedRepoKey: string | undefined;

  const refusal = await memberBranchRefusal(issueId, roots, resolveGitEnv, readBranch);
  if (refusal) {
    logActivity('sync_main_blocked', refusal.reason, issueId);
    for (const root of roots) {
      repos.push(root.repoKey === refusal.repoKey
        ? { repoKey: root.repoKey, success: false, reason: refusal.reason }
        : { repoKey: root.repoKey, success: false, skipped: true, reason: `[${root.repoKey}] Skipped because ${refusal.repoKey} is not on its feature branch` });
    }
    return { success: false, repos, reason: refusal.reason };
  }

  for (const root of roots) {
    // PAN-6944: a wrapper sub-repo or member is labelled by its key; each merges its own origin/<targetBranch>.
    const keyed = isKeyedRoot(root);
    if (failedRepoKey) {
      repos.push({
        repoKey: root.repoKey,
        success: false,
        skipped: true,
        reason: `[${root.repoKey}] Skipped because sync failed in ${failedRepoKey}`,
      });
      continue;
    }

    if (keyed) {
      console.log(`[sync-main] [${root.repoKey}] Syncing origin/${root.targetBranch}`);
      logActivity('sync_main_repo_start', `[${root.repoKey}] Syncing origin/${root.targetBranch}`, issueId);
    }
    // PAN-6702: every git process below runs through the registered git dir, never `<root>/.git`.
    // PAN-4820: a hidden Deft install is lifted so skip-worktree files do not abort the merge.
    const result = await resolveGitEnv(issueId, root).then(
      (gitEnv) => withDeftInstallLifted(
        root.dir,
        targetRefOf(issueId, root.targetBranch),
        (liftedEnv) => syncRepo(root.dir, issueId, root.targetBranch, signal, liftedEnv ?? gitEnv),
        gitEnv,
      ).catch((error: unknown): Awaited<ReturnType<SyncRepo>> => {
        if (error instanceof DeftLiftError) return { success: false, reason: error.message };
        throw error;
      }),
      (error: unknown): Awaited<ReturnType<SyncRepo>> => ({ success: false, reason: (error as Error).message }),
    );
    const prefixPaths = (paths: string[] | undefined) => keyed && paths
      ? paths.map(path => `${root.repoKey}/${path}`)
      : paths;
    const repoResult: SyncMainRepoResult = { ...result, repoKey: root.repoKey };
    if (result.changedFiles !== undefined) repoResult.changedFiles = prefixPaths(result.changedFiles);
    if (result.conflictFiles !== undefined) repoResult.conflictFiles = prefixPaths(result.conflictFiles);
    if (result.reason && keyed) repoResult.reason = `[${root.repoKey}] ${result.reason}`;
    repos.push(repoResult);
    if (!result.success) failedRepoKey = root.repoKey;
  }

  const completedRepos = repos.filter(repo => !repo.skipped);
  const changedFiles = completedRepos.flatMap(repo => repo.changedFiles ?? []);
  const conflictFiles = completedRepos.flatMap(repo => repo.conflictFiles ?? []);
  const countedRepos = completedRepos.filter(repo => repo.commitCount !== undefined);
  const failedRepo = completedRepos.find(repo => !repo.success);
  const aggregate: SyncMainResult = { success: !failedRepo, repos };

  if (completedRepos.length > 0 && completedRepos.every(repo => repo.alreadyUpToDate === true)) {
    aggregate.alreadyUpToDate = true;
  }
  if (countedRepos.length > 0) {
    aggregate.commitCount = countedRepos.reduce((sum, repo) => sum + (repo.commitCount ?? 0), 0);
  }
  if (completedRepos.some(repo => repo.changedFiles !== undefined)) aggregate.changedFiles = changedFiles;
  if (completedRepos.some(repo => repo.conflictFiles !== undefined)) aggregate.conflictFiles = conflictFiles;
  if (failedRepo?.reason) aggregate.reason = failedRepo.reason;

  return aggregate;
}
