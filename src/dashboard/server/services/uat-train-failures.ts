/**
 * PAN-7746: which projects the merge train failed to reconcile, so that a
 * failure that lasts is logged once per reason, again after a day, and once at
 * its end. In memory: a restart logs it once more.
 */
const LOG_AGAIN_MS = 24 * 60 * 60_000;

const failures = new Map<string, { reason: string; loggedAt: number }>();

/** True: log it. */
export function noteTrainFailure(key: string, reason: string, nowMs: number): boolean {
  const known = failures.get(key);
  if (known && known.reason === reason && nowMs - known.loggedAt < LOG_AGAIN_MS) return false;
  failures.set(key, { reason, loggedAt: nowMs });
  return true;
}

/** True: it had failed. */
export function noteTrainSuccess(key: string): boolean {
  return failures.delete(key);
}
