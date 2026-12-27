/**
 * PAN-7593: a review needs an open pull request, or its verdict has nowhere to
 * go. The review door asks here before it starts a reviewer.
 */
import { shouldSkipDispatchAsMerged } from '../../../../lib/cloister/merge-verification.js';
import { askingForge, ForgeNoAnswerError } from '../../../../lib/cloister/review-dispatch-failure.js';
import { issuePushPolicy } from '../../../../lib/projects/push-policy.js';
import { refreshIssuePullRequestStateNow } from '../../services/issue-pr-refresh.js';
import { getIssueStateForDecision } from '../../services/issue-state-for-decision.js';

/** Whether Overdeck knows an open pull request of the issue without asking for it. */
async function knownOpen(issueId: string): Promise<boolean> {
  const derived = await getIssueStateForDecision(issueId).catch(() => null);
  return Boolean(derived?.pr) && derived?.state !== 'merged';
}

/** Why no reviewer starts for a branch without a pull request, and what to do. */
export function noPullRequestMessage(issueId: string, branchName: string): string {
  return issuePushPolicy(issueId) === 'operator'
    ? `${branchName} has no pull request, so a verdict would have nowhere to go. Overdeck does not open it, because you push this project yourself. Open the pull request, then run pan review request ${issueId}.`
    : `${branchName} has no pull request and Overdeck could not open one, so a verdict would have nowhere to go. Commit work that differs from the target branch, or open the pull request, then run pan review request ${issueId}.`;
}

/**
 * Open the pull request of the pushed branch when there is none. Throws a
 * sentence that says what to do when there can be none, and a
 * `ForgeNoAnswerError` when the forge did not answer, which is tried again.
 *
 * It can have merged while verification ran. Then nothing is opened: its work is
 * on the target branch already, and `spawnReviewRoleForIssue`, which asks the
 * same question, records the skip (PAN-5851). As long as that is not known,
 * nothing is opened either.
 */
export async function ensureReviewPullRequest(issueId: string, workspacePath: string, branchName: string): Promise<void> {
  if (await knownOpen(issueId)) return;
  const merged = await shouldSkipDispatchAsMerged(issueId);
  if (merged.skip || merged.followUpPr !== undefined) return;
  if (merged.unreadable) throw new ForgeNoAnswerError(`whether ${branchName} is merged is not known: ${merged.reason}`);
  const { artifacts } = await askingForge(async () => {
    const { createReviewArtifactsForIssue } = await import('../../../../lib/review-artifacts.js');
    return createReviewArtifactsForIssue(issueId, workspacePath);
  });
  if (artifacts.some((artifact) => artifact.created)) refreshIssuePullRequestStateNow(issueId);
  if (artifacts.some((artifact) => artifact.url)) return;
  throw new Error(noPullRequestMessage(issueId, branchName));
}
