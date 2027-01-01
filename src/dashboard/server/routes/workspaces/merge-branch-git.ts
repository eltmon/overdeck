/**
 * Git steps of the merge route that need nothing from a merge run: whether a
 * feature branch already contains its target, and the approve route's push of
 * local main. Moved out of `merge-ops.ts` (PAN-5780) to keep that file under
 * its size cap.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MainDivergedError, gitPush } from '../../../../lib/git/operations.js';
import { fetchAgain } from '../../../../lib/git/fetch-again.js';
import { operatorPushRefusal } from '../../../../lib/projects/push-policy.js';
import { ticketTextRefusal } from '../../../../lib/work/ticket-text-check.js';

const execFileAsync = promisify(execFile);

/**
 * Check whether origin/branchName already contains origin/targetBranch.
 * If true, no rebase is needed — the branch is already up to date with target.
 */
export async function isBranchAlreadyRebased(
  workspacePath: string,
  branchName: string,
  targetBranch: string,
  /** PAN-6735: the workspace's trusted git environment (`workspaceRootGitEnv`). */
  gitEnv?: NodeJS.ProcessEnv,
): Promise<{ alreadyRebased: boolean; currentHead?: string }> {
  const env = gitEnv ? { env: gitEnv } : {};
  try {
    await Promise.all([
      fetchAgain(() => execFileAsync('git', ['fetch', 'origin', targetBranch], { cwd: workspacePath, encoding: 'utf-8', timeout: 15000, ...env })),
      fetchAgain(() => execFileAsync('git', ['fetch', 'origin', branchName], { cwd: workspacePath, encoding: 'utf-8', timeout: 15000, ...env })),
    ]);
    await execFileAsync(
      'git',
      ['merge-base', '--is-ancestor', `origin/${targetBranch}`, `origin/${branchName}`],
      { cwd: workspacePath, encoding: 'utf-8', timeout: 5000, ...env }
    );
    const { stdout: currentHead } = await execFileAsync(
      'git',
      ['rev-parse', `origin/${branchName}`],
      { cwd: workspacePath, encoding: 'utf-8', timeout: 5000, ...env }
    );
    return { alreadyRebased: true, currentHead: currentHead.trim() };
  } catch (error) {
    console.warn(`[merge] Could not determine whether ${branchName} contains origin/${targetBranch}: ${error instanceof Error ? error.message : String(error)}`);
    return { alreadyRebased: false };
  }
}

/**
 * The approve route's push of the feature branch. Answers why nothing may be published (PAN-8090), and then the route
 * starts no review of those commits. A push that fails is only noted.
 */
export async function pushApprovedBranch(issueId: string, workspacePath: string, branchName: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const refusal = await ticketTextRefusal(issueId, workspacePath, env, `refs/heads/${branchName}`);
  // PAN-7128: only the operator pushes an operator-push branch.
  if (refusal || operatorPushRefusal(issueId)) return refusal;
  try {
    await execFileAsync('git', ['push', 'origin', branchName], { cwd: workspacePath, encoding: 'utf-8', env });
  } catch (error) {
    console.log(`Feature branch push note: ${error instanceof Error ? error.message : String(error)}`);
  }
  return null;
}

export interface ApprovePushResult {
  pushed: boolean;
  httpStatus?: number;
  error?: string;
}

export async function pushApproveMain(
  issueId: string,
  projectPath: string,
): Promise<ApprovePushResult> {
  try {
    await gitPush(projectPath, 'origin', 'main', { issueId });
    return { pushed: true };
  } catch (pushErr: unknown) {
    if (pushErr instanceof MainDivergedError) {
      // Do NOT hard-reset local main here: that is a destructive operation that
      // must be explicit/user-confirmed, not a silent side-effect of a failed push.
      // PAN-3917: the old `markWorkspaceStuck` record flag is gone. The 409 below
      // IS the signal — a diverged main leaves the merge run failed with the
      // recovery instructions, and the next attempt re-reads git, so nothing has
      // to remember that this happened.
      const error = `Push aborted: origin/main has advanced past your local ancestor (remote: ${pushErr.remoteSha?.slice(0, 7)}, local: ${pushErr.localSha?.slice(0, 7)}). A hotfix may have landed. To recover, preserve local commits: cd ${projectPath} && git fetch origin main && git merge origin/main, resolve any conflicts, then push main and retry.`;
      return { pushed: false, httpStatus: 409, error };
    }
    const message = pushErr instanceof Error ? pushErr.message : String(pushErr);
    const error = `Merge succeeded but push failed! Your work is safe locally.\nPlease push manually: cd ${projectPath} && git push origin main\nError: ${message}`;
    return { pushed: false, httpStatus: 400, error };
  }
}
