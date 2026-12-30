/**
 * How the review doors push a verified branch, wherever its workspace is. Moved
 * out of `review-pipeline.ts`.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { pushLocalReviewBranches } from '../../../../lib/cloister/review-branch-push.js';

const execAsync = promisify(exec);

/** Where the workspace lives, and how a command reaches its machine (`flyExecCmd`, which `workspaces.ts` owns). */
interface ReviewPushPlace {
  isRemote: boolean;
  vmName?: string;
  remoteCommand: (vmName: string, command: string) => string;
}

const pushRemoteReviewBranch = async (vmName: string, workspacePath: string, branchName: string, remoteCommand: ReviewPushPlace['remoteCommand']): Promise<void> => {
  const command = `cd ${workspacePath} && GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=true SSH_ASKPASS=true git push origin ${branchName}`;
  await execAsync(remoteCommand(vmName, command), { encoding: 'utf-8', timeout: 30_000 });
};

/** Push the verified branch, wherever the workspace lives. */
export async function pushReviewBranch(
  issueId: string,
  workspacePath: string,
  place: ReviewPushPlace,
  branchName: string,
): Promise<void> {
  if (place.isRemote && place.vmName) {
    await pushRemoteReviewBranch(place.vmName, workspacePath, branchName, place.remoteCommand);
    return;
  }
  await pushLocalReviewBranches(issueId, workspacePath);
}

/**
 * Push the feature branch of every repo in the workspace (PAN-2948).
 *
 * A polyrepo workspace root is a one-commit wrapper repo with no remote and no
 * feature branch — pushing there fails and, on the verified-dispatch path,
 * kills the whole re-review pipeline. Loop the resolved repo roots instead
 * (mirrors rebase-helper.ts), skipping repos whose feature branch doesn't
 * exist locally (untouched sub-repos). Monorepo resolves to a single root at
 * the workspace path, preserving the previous behavior.
 */
export async function pushFeatureBranches(issueId: string, workspacePath: string): Promise<void> {
  await pushLocalReviewBranches(issueId, workspacePath);
}
