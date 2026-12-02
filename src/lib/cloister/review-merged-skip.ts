/**
 * PAN-5851: a review dispatch the merged-PR guard refused
 * (`shouldSkipDispatchAsMerged`). The branch's PR is merged and it carries no
 * open follow-up PR, so nothing will ever review this head.
 *
 * Left alone, the skip repeated forever: the verification pass still owed its
 * dispatch (`dispatchOwed`), so every dashboard restart re-adopted it through
 * boot adoption and skipped again, and the `verification.passed` journal tail
 * sent deacon-lite's undispatched-review recovery back to the door hourly.
 * Recording the skip ends both: the owed dispatch is cleared, and
 * `review.skipped-merged` is a terminal journal tail that no recovery routine
 * re-requests. See docs/PIPELINE-GATES.md.
 */
import { appendPipelineEntry } from './pipeline-journal.js';
import { clearVerificationDispatchOwed } from './verification-worker-supervisor.js';

export function recordReviewSkippedAsMerged(issueId: string, workspacePath: string, reason: string): void {
  // First: a restart after this point owes nothing, so it cannot re-adopt the skip.
  clearVerificationDispatchOwed(issueId);
  appendPipelineEntry(workspacePath, {
    type: 'review.skipped-merged',
    issueId: issueId.toUpperCase(),
    source: 'request-review',
    data: { reason },
  });
}
