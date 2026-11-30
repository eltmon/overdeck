/**
 * PAN-5760: a verification that could not run.
 *
 * A required gate whose container is down (`infraUnavailable`, PAN-2461) says
 * nothing about the code. The runner journals `verification.deferred` instead
 * of `verification.failed`, so readers can tell "the stack was down" from
 * "the work agent owes rework". deacon-lite re-requests a deferred review-door
 * verification (`recoverStalledReviews`); the runner restores a reclaimed
 * stack at the start of every run (PAN-5623).
 *
 * The retry is bounded. The third consecutive review-door deferral at the same
 * PR head means the stack will not start: deacon-lite stops re-requesting, and
 * the Flywheel board shows a needs-you blocker derived from the journal. The
 * runner also emits a needs-you activity entry when it journals that deferral;
 * that is best-effort, because the detached verification worker has no
 * activity store and drops it. A new PR head, or any verification that
 * reaches a verdict, starts the count over.
 */
// Type-only at load: the Flywheel board (pure, no I/O) imports the counter.
import type { PipelineJournalEntry } from './pipeline-journal.js';

/** Consecutive deferrals at one head before retries stop and the operator is told. */
export const VERIFICATION_DEFERRAL_CAP = 3;

/**
 * The verification source whose deferral deacon-lite never retries. The merge
 * door reports a deferral as a failed merge (see the runner), and a review
 * request is the wrong door for a merge that is already approved.
 */
export const MERGE_VERIFY_SOURCE = 'merge-verify';

const VERIFICATION_OUTCOMES: ReadonlySet<string> = new Set([
  'verification.passed',
  'verification.failed',
  'verification.deferred',
]);

/**
 * How many `verification.deferred` entries end the journal's verification
 * history, all at the head of the newest one. Only verification outcomes
 * count: the `review.requested`, `verification.started` and `stack.*` entries
 * of each retry sit between the deferrals and do not break the run. A pass, a
 * failure, or a deferral at another head ends it. Merge-door deferrals are
 * skipped: deacon-lite never retries them, so they are not part of the run.
 */
export function consecutiveVerificationDeferrals(entries: readonly PipelineJournalEntry[]): number {
  let count = 0;
  let head: unknown;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!VERIFICATION_OUTCOMES.has(entry.type)) continue;
    if (entry.type !== 'verification.deferred') break;
    if (entry.source === MERGE_VERIFY_SOURCE) continue;
    const entryHead = entry.data?.['head'];
    if (count === 0) head = entryHead;
    else if (entryHead !== head) break;
    count += 1;
  }
  return count;
}

export interface VerificationDeferralInput {
  readonly issueId: string;
  readonly workspacePath: string;
  /** The runner's log prefix: `request-review`, `review` or `merge-verify`. */
  readonly source: string;
  readonly failedCheck: string;
  readonly reason: string;
  /** The PR head identity (`readPrHeadIdentity`), never the workspace head. */
  readonly head: string | undefined;
}

/**
 * Journal one deferral. When it is the `VERIFICATION_DEFERRAL_CAP`th review-door
 * deferral in a row at this PR head, emit a needs-you activity entry
 * (best-effort, see above): deacon-lite stops retrying from here. Returns the
 * consecutive count, this deferral included. Never throws.
 */
export async function recordVerificationDeferral(input: VerificationDeferralInput): Promise<number> {
  const issueId = input.issueId.toUpperCase();
  const { appendPipelineEntry, readPipelineJournal } = await import('./pipeline-journal.js');
  appendPipelineEntry(input.workspacePath, {
    type: 'verification.deferred',
    issueId,
    source: input.source,
    data: { failedCheck: input.failedCheck, reason: input.reason, ...(input.head ? { head: input.head } : {}) },
  });
  const count = consecutiveVerificationDeferrals(readPipelineJournal(input.workspacePath));
  if (count === VERIFICATION_DEFERRAL_CAP && input.source !== MERGE_VERIFY_SOURCE) {
    try {
      const { surfaceIssueFeedbackNeedsYou } = await import('./feedback-target.js');
      await surfaceIssueFeedbackNeedsYou(
        issueId,
        `the stack for ${issueId} will not start: ${input.failedCheck} could not run ${count} times`
          + `${input.head ? ` at ${input.head}` : ''} (${input.reason}). Verification is not retried until the stack is fixed and review is requested again.`,
        { failedCheck: input.failedCheck, reason: input.reason, deferrals: count, ...(input.head ? { head: input.head } : {}) },
      );
    } catch (err) {
      console.warn(`[deferred-verification] Could not raise needs-you for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return count;
}

/**
 * Why deacon-lite should re-request a deferred verification, or null when it
 * must not: the deferral came from the merge door, or the cap is reached. The
 * caller applies the usual age, pause, live-reviewer and cooldown checks.
 */
export function deferredVerificationRetryReason(entries: readonly PipelineJournalEntry[], last: PipelineJournalEntry): string | null {
  if (last.type !== 'verification.deferred' || last.source === MERGE_VERIFY_SOURCE) return null;
  const count = consecutiveVerificationDeferrals(entries);
  if (count >= VERIFICATION_DEFERRAL_CAP) return null;
  const failedCheck = typeof last.data?.['failedCheck'] === 'string' ? last.data['failedCheck'] : 'a gate';
  return `verification could not run (${failedCheck}: its container was not running); retrying (deferral ${count}/${VERIFICATION_DEFERRAL_CAP})`;
}
