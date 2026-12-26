/**
 * The plan of an issue that is reviewed from an external worktree (PAN-7003).
 *
 * `findPlanSync` takes the issue id from a folder named `feature-<id>`, so it
 * finds nothing in a folder its owner named. The review's manifest and the pull
 * request's title and body ask here first, by issue id.
 */
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { externalReviewCheckout } from '../workspace-manager/issue-members.js';
import { findPlanSync, findSpecByIssue } from './io.js';

/**
 * The plan's path when `workspacePath` is the issue's recorded external
 * worktree: the spec on that branch, else the one `pan plan` committed in the
 * issue's pipeline workspace, else the one on the project's main checkout.
 * Null for every other workspace, whose readers keep their own lookup.
 */
export function externalReviewPlanPath(issueId: string, workspacePath: string): string | null {
  if (externalReviewCheckout(issueId)?.path !== workspacePath) return null;
  const onBranch = findSpecByIssue(workspacePath, issueId);
  if (onBranch) return onBranch.path;
  const pipelineWorkspace = getIssueWorkspacePath(issueId);
  return pipelineWorkspace ? findPlanSync(pipelineWorkspace) : null;
}
