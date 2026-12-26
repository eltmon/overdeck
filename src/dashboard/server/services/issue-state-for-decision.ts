import type { DerivedIssueState } from '@overdeck/contracts';

import { confirmClosedForRemoval } from '../../../lib/cloister/issue-closed.js';
import { readRepoPullRequestsNow } from '../../../lib/overdeck/pr-listing.js';
import { getDerivedIssueState } from './derived-issue-state.js';

/**
 * The state for code that acts on it. Where the local GitHub state cannot say
 * whether there is a pull request, as in the first moments after a start,
 * GitHub is asked now. `prUnknown` is then set only when GitHub did not answer
 * either, and the caller must not act (PAN-7396).
 */
export async function getIssueStateForDecision(issueId: string): Promise<DerivedIssueState> {
  const derived = await getDerivedIssueState(issueId);
  return derived.prUnknown ? getDerivedIssueState(issueId, { readMemberPullRequests: readRepoPullRequestsNow }) : derived;
}

/**
 * The state for a merge. The local GitHub state may know an earlier merged
 * pull request of the issue and not yet the new one, so "merged" is believed
 * only from GitHub. Without an answer the state is not `merged`, and the merge
 * gate, which asks GitHub itself, refuses.
 */
export async function getIssueStateBeforeMerge(issueId: string): Promise<DerivedIssueState> {
  const derived = await getDerivedIssueState(issueId);
  return derived.state === 'merged' ? getDerivedIssueState(issueId, { readMemberPullRequests: readRepoPullRequestsNow }) : derived;
}

/**
 * Whether the work on an issue is over, for a deletion: its tracker says closed
 * now, or GitHub says now that its pull request merged. Silence means no.
 */
export async function isIssueFinishedNow(issueId: string): Promise<boolean> {
  if (await confirmClosedForRemoval(issueId) === null) return true;
  const derived = await getDerivedIssueState(issueId, { readMemberPullRequests: readRepoPullRequestsNow }).catch(() => null);
  return derived?.state === 'merged';
}

/** What a refusal says when `prUnknown` is still set. */
export function pullRequestUnknownMessage(issueId: string): string {
  return `GitHub did not say whether ${issueId} has a pull request, so nothing was started`;
}
