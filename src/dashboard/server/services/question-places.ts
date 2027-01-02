/**
 * When people who cannot answer hear that work waits for the operator, and in which words (PAN-8481).
 *
 * A question or a permission request goes to the operator alone. A place that others read, such as a channel, a space
 * or an issue, gets nothing about it for 4 hours, and then this one sentence, which has nothing of the question in it.
 */
export const QUESTION_OVERDUE_MS = 4 * 3_600_000;

/** The second half matters: a reader could think that their own "yes" is wanted. */
export const WAITS_FOR_OPERATOR = 'This waits for a decision by the person who runs Overdeck. You do not need to do anything.';

/** A time that cannot be read is not overdue: then the place stays quiet. */
export function isQuestionOverdue(askedAtMs: number, nowMs: number): boolean {
  return nowMs - askedAtMs >= QUESTION_OVERDUE_MS;
}
