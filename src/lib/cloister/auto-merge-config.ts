export const AUTO_MERGE_COOLDOWN_MS = 300_000;

/** PAN-7238: how long a due row may wait for the checks of its head: twice a slow CI run. */
export const CHECKS_WAIT_LIMIT_MS = 60 * 60_000;

/** In the reason of a row that used up that wait; the scheduler tells it from a row blocked for another reason (PAN-7368). */
export const CHECKS_WAIT_OVER = 'waited 60 minutes for its checks';

/** GitHub's clock against ours; an approval that is this little newer than the row is the one the row was scheduled for. */
const CLOCK_TOLERANCE_MS = 5_000;

/**
 * PAN-7368: the head was approved (again) after this row was scheduled, so the
 * row's window to cancel does not count for it. An approval that is still in
 * the future says nothing (PAN-7389, `review-order.ts`): every new row would be
 * older than it, and be stopped and scheduled again until that time.
 */
export function approvedAfterScheduling(approvedAt: string | undefined, row: { scheduledAt: string }, now: number): boolean {
  const at = Date.parse(approvedAt ?? '');
  return at > Date.parse(row.scheduledAt) + CLOCK_TOLERANCE_MS && at <= now;
}
