/**
 * A review that a budget refused, kept until it can start (PAN-7866, FR-3).
 *
 * Every door that promises a review journals a budget refusal here as
 * `review.budget-refused`: a review request, Request review, Review again,
 * restart, approve and a move to In Review. Deacon-lite's
 * `recoverUndispatchedReviews` repeats the request once no open budget hold
 * refuses it. A strike review has its own retry and is not journaled here.
 *
 * The work agent can write the journal. A repeated request therefore never runs
 * a weaker review than the configured one, and `force` gives an agent nothing
 * that `POST /api/review/:issueId/request` does not accept from it already.
 */
import type { ReviewMode } from '../config-yaml.js';
import { appendPipelineEntry, type PipelineJournalEntry } from './pipeline-journal.js';
import { readPrimaryHead8 } from './verified-head.js';

export interface OwedReviewRequest {
  /** Review again although the head has its verdict. */
  force?: boolean;
  /** The mode that was chosen for this request only. */
  reviewMode?: ReviewMode;
}

/** Journals a review that its budget refused; does nothing for any other result. Never throws. */
export async function recordOwedReview(
  issueId: string,
  workspacePath: string,
  result: { budgetHeld?: boolean; message: string },
  request: OwedReviewRequest = {},
): Promise<void> {
  if (!result.budgetHeld) return;
  const head = await readPrimaryHead8(issueId, workspacePath).catch(() => null);
  appendPipelineEntry(workspacePath, {
    type: 'review.budget-refused',
    issueId: issueId.toUpperCase(),
    source: 'review-budget',
    data: {
      reason: result.message,
      ...(head ? { head } : {}),
      ...(request.force ? { force: true } : {}),
      ...(request.reviewMode ? { reviewMode: request.reviewMode } : {}),
    },
  });
}

const STRICTNESS: readonly ReviewMode[] = ['none', 'quick', 'full'];

/**
 * What a `review.budget-refused` entry asked for beyond an ordinary review, or
 * null. A mode is the stricter of the chosen one and the configured one.
 */
export function owedReviewRequest(entry: Pick<PipelineJournalEntry, 'type' | 'data'>, configured: ReviewMode): OwedReviewRequest | null {
  if (entry.type !== 'review.budget-refused') return null;
  const force = entry.data?.['force'] === true;
  const asked = STRICTNESS.indexOf(entry.data?.['reviewMode'] as ReviewMode);
  if (!force && asked === -1) return null;
  return {
    ...(force ? { force } : {}),
    ...(asked === -1 ? {} : { reviewMode: STRICTNESS[Math.max(asked, STRICTNESS.indexOf(configured))]! }),
  };
}
