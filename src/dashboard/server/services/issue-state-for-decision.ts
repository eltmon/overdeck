import type { DerivedIssueState } from '@overdeck/contracts';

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

/** What a refusal says when `prUnknown` is still set. */
export function pullRequestUnknownMessage(issueId: string): string {
  return `GitHub did not say whether ${issueId} has a pull request, so nothing was started`;
}
