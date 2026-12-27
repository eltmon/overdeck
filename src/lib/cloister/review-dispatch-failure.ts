/**
 * PAN-4506. A review kickoff that the terminal backend rejected outright
 * (invalid_request) never started — there is no reviewer to recover, so this
 * is journaled as a dead end rather than a stall, and the operator is told
 * directly. Called from spawnReviewRoleForIssue's catch; must never throw,
 * or a dispatch-failure record would turn into a second failure.
 */
import { isNoAnswer } from '../github-quota/no-answer.js';
import { passingReason } from './merge-refusal.js';
import { appendPipelineEntry, readPipelineJournal } from './pipeline-journal.js';

/** The Activity feed cuts a row's sentence at 400 characters; the step must not be what is cut off. */
const MAX_BEFORE_STEP = 290;

/** An entry about a review that Overdeck gave up on, with what the operator can do about it (PAN-7478).
 * `buttonOnly`: the breaker for automatic requests is open, and `pan review request` meets it too. */
export function thenRequestReview(message: string, issueId: string, buttonOnly = false): string {
  const text = message.trim().replace(/\.$/, '');
  return `${text.length > MAX_BEFORE_STEP ? `${text.slice(0, MAX_BEFORE_STEP - 1).trimEnd()}…` : `${text}.`} Request the review again on the issue page${buttonOnly ? '' : `, or run pan review request ${issueId}`}.`;
}

export interface ReviewDispatchFailureInput {
  readonly issueId: string;
  readonly workspace: string;
  readonly reviewer: string;
  readonly error: string;
}

export async function recordReviewDispatchFailure(input: ReviewDispatchFailureInput): Promise<void> {
  const issueId = input.issueId.toUpperCase();
  try {
    appendPipelineEntry(input.workspace, {
      type: 'review.dispatch-failed',
      issueId,
      source: 'review-agent',
      data: { reviewer: input.reviewer, error: input.error },
    });
    const { surfaceIssueFeedbackNeedsYou } = await import('./feedback-target.js');
    await surfaceIssueFeedbackNeedsYou(issueId, thenRequestReview(`review kickoff rejected: ${input.error}`, issueId), {
      reviewer: input.reviewer,
      error: input.error,
    });
  } catch (err) {
    console.warn(`[review-dispatch-failure] Could not record dispatch failure for ${issueId}:`, err);
  }
}

/**
 * PAN-7593: the forge did not answer, so nothing is known and nothing was
 * refused. The review waits for a later try, however often this happens.
 */
export class ForgeNoAnswerError extends Error {
  override readonly name = 'ForgeNoAnswerError';
}

/** Run one step that needs the forge (a push, a pull request), and tell "no answer" from "no". */
export async function askingForge<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isNoAnswer(error) || passingReason(message)) throw new ForgeNoAnswerError(message, { cause: error });
    throw error;
  }
}

/** After this many tries in a row without an answer a person hears of it, once. The tries go on. */
const NO_ANSWER_TOLD_AFTER = 3;

/** PAN-5619: the journal source of a review-request pipeline failure. */
export const REVIEW_PIPELINE_FAILURE_SOURCE = 'request-review';

/**
 * PAN-5619. The review-request pipeline (verify → push → dispatch) runs in the
 * background, and a throw from it used to reach only the dashboard log. It is
 * journalled as `review.dispatch-failed` (source `request-review`) with the
 * error and the head it failed at, so `pan show` reports it and deacon-lite
 * stops re-requesting a review that fails the same way every time
 * (`isRepeatedPipelineFailure`). Returns the error text for the caller's own
 * report. Never throws.
 */
export function recordReviewPipelineFailure(issueId: string, workspacePath: string, error: unknown): string {
  const detail = (error instanceof Error ? error.message : '') || String(error);
  const canonicalIssueId = issueId.toUpperCase();
  console.error(`[request-review] Background pipeline failed for ${canonicalIssueId}: ${detail}`);
  void (async () => {
    try {
      const { readPrimaryHead8 } = await import('./verified-head.js');
      const head = await readPrimaryHead8(canonicalIssueId, workspacePath).catch(() => undefined);
      const entry = {
        type: 'review.dispatch-failed' as const,
        issueId: canonicalIssueId,
        source: REVIEW_PIPELINE_FAILURE_SOURCE,
        data: { reviewer: 'review', error: detail, ...(head ? { head } : {}), ...(error instanceof ForgeNoAnswerError ? { noAnswer: true } : {}) },
      };
      const repeated = isRepeatedPipelineFailure(readPipelineJournal(workspacePath), entry);
      appendPipelineEntry(workspacePath, entry);
      if (entry.data.noAnswer && triesWithoutAnswer(readPipelineJournal(workspacePath)) === NO_ANSWER_TOLD_AFTER) {
        const { surfaceIssueFeedbackNeedsYou } = await import('./feedback-target.js');
        await surfaceIssueFeedbackNeedsYou(
          canonicalIssueId,
          `the review of ${canonicalIssueId} waits, because the server of its pull request did not answer ${NO_ANSWER_TOLD_AFTER} times. Overdeck tries again about every hour. Check the internet connection of this computer; to try at once, run pan review request ${canonicalIssueId}`,
          { error: detail },
        );
      }
      if (repeated) {
        const { surfaceIssueFeedbackNeedsYou } = await import('./feedback-target.js');
        await surfaceIssueFeedbackNeedsYou(
          canonicalIssueId,
          thenRequestReview(`review dispatch failed twice with the same error${head ? ` at ${head}` : ''} and is not retried: ${detail}`, canonicalIssueId),
          { error: detail, ...(head ? { head } : {}) },
        );
      }
    } catch (err) {
      console.warn(`[review-dispatch-failure] Could not record pipeline failure for ${canonicalIssueId}:`, err);
    }
  })();
  return detail;
}

type FailureEntry = { type: string; source?: string; data?: Record<string, unknown> };

/**
 * True when `failure` repeats the previous review-pipeline failure in
 * `entries`: the same error at the same head. deacon-lite re-requests a
 * failed review once, so a transient failure (a network error on the push, a
 * forge 5xx) gets another try, and stops when the retry fails identically.
 * A dispatch that launched reviewers in between starts the comparison over;
 * a request-route re-request does not. `failure` is
 * either not in `entries` yet, or is the very object from `entries` (compared
 * by identity, so it is never compared with itself).
 */
export function isRepeatedPipelineFailure(entries: readonly FailureEntry[], failure: FailureEntry): boolean {
  if (failure.data?.['noAnswer'] === true) return false; // PAN-7593: no answer is no reason to give up.
  let previous: FailureEntry | undefined;
  for (const entry of entries) {
    if (entry === failure) break;
    // Only a run that launched reviewers starts over. A request-route
    // re-request (`via: 'request-review'`) launched nothing by itself.
    if (entry.type === 'review.dispatched'
      || (entry.type === 'review.redispatched' && entry.data?.['via'] !== 'request-review')) previous = undefined;
    if (entry.type === 'review.dispatch-failed' && entry.source === REVIEW_PIPELINE_FAILURE_SOURCE) previous = entry;
  }
  if (!previous) return false;
  return previous.data?.['error'] === failure.data?.['error'] && previous.data?.['head'] === failure.data?.['head'];
}

/** How many tries in a row ended without an answer from the forge, the newest included. */
function triesWithoutAnswer(entries: readonly FailureEntry[]): number {
  const failures = entries.slice(entries.findLastIndex((entry) => entry.type === 'review.verdict' || entry.type === 'review.dispatched') + 1)
    .filter((entry) => entry.type === 'review.dispatch-failed' && entry.source === REVIEW_PIPELINE_FAILURE_SOURCE);
  return failures.length - 1 - failures.findLastIndex((entry) => entry.data?.['noAnswer'] !== true);
}
