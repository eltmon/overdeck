/**
 * PAN-8021: what a review request of a stays-local issue is told when there is
 * nothing to review. The answer is read from the server's records and git now,
 * not from the board's cached state, which can be older than the author's
 * newest commit.
 */
import type { GuardedReviewRequestOutcome } from '../../../../lib/cloister/request-review-pipeline.js';
import { refuseMergedReview } from '../../../../lib/cloister/merged-review-refusal.js';
import { readLocalReview } from '../../../../lib/overdeck/derived-local-review.js';
import { issueStaysLocal } from '../../../../lib/projects/stays-local.js';

/** Null when the review may start, and for every other issue. `force`: an approved commit is reviewed again. */
export async function answerForLocalReview(issueId: string, force: boolean): Promise<GuardedReviewRequestOutcome | null> {
  if (!issueStaysLocal(issueId)) return null;
  const review = await readLocalReview(issueId);
  if (review?.merged) return refuseMergedReview(issueId);
  return review?.reviewState === 'approved' && review.checks === 'green' && !force ? { kind: 'already-passed' } : null;
}
