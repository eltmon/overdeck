/**
 * Poll cadence for IssueDataService (PAN-4507).
 *
 * Pure delay math: no I/O, no timers. The service feeds in the current
 * unchanged streak and the rate-limit inputs from CacheService, and arms its
 * timer with the returned delay. The reason names the term that set the delay,
 * for `GET /api/cache-status`.
 */

/**
 * Per-tracker poll intervals (ms). GitHub's is only how often the schedule is
 * looked at: `github-issue-schedule.ts` says which repositories are read (PAN-7396).
 */
export const POLL_INTERVALS = {
  github:  { default: 900_000, min: 60_000, max: 900_000 },
  linear:  { default: 60_000, min: 15_000, max: 900_000 },
  rally:   { default: 120_000, min: 60_000, max: 1_800_000 },
  jira:    { default: 120_000, min: 60_000, max: 1_800_000 },
};

/** Waits after a poll that failed (ms): doubling from the first to the last. */
export const FAILED_POLL_BACKOFF = { firstMs: 60_000, maxMs: 1_800_000 };

export type PollIntervals = { default: number; min: number; max: number };
export type PollIntervalReason = 'default' | 'unchanged-backoff' | 'rate-limit-backoff' | 'rate-limit-suspended' | 'quota-pause' | 'repository-due' | 'failure-backoff';

/** Longest wait for a rate-limit reset before polling again. */
export const MAX_SUSPENSION_MS = 3_600_000;

/** Unchanged backoff: default doubled once per consecutive unchanged poll, capped at max. */
export function unchangedBackoffMs(intervals: PollIntervals, unchangedStreak: number): number {
  return Math.min(intervals.default * 2 ** Math.max(0, unchangedStreak), intervals.max);
}

/**
 * The longer of the unchanged backoff and the rate-limit backoff wins. A
 * rate-limit suspension then replaces the delay, and a quota pause can only
 * lengthen it, as can the wait after a failed poll. Rate limit wins a tie with
 * the unchanged backoff.
 */
export function computePollDelay(input: {
  intervals: PollIntervals;
  unchangedStreak: number;
  rateBackoffMs: number;
  suspendMs: number;
  quotaPauseMs: number;
  failureMs?: number;
}): { delayMs: number; reason: PollIntervalReason } {
  const { intervals, unchangedStreak, rateBackoffMs, suspendMs, quotaPauseMs, failureMs = 0 } = input;
  const unchangedMs = unchangedBackoffMs(intervals, unchangedStreak);
  const rateMs = Math.min(Math.max(intervals.default + rateBackoffMs, intervals.min), intervals.max);

  let delayMs = Math.max(unchangedMs, rateMs);
  let reason: PollIntervalReason =
    rateMs > intervals.default && rateMs >= unchangedMs ? 'rate-limit-backoff'
      : unchangedMs > intervals.default ? 'unchanged-backoff'
        : 'default';

  if (suspendMs > 0) {
    delayMs = Math.min(suspendMs, MAX_SUSPENSION_MS);
    reason = 'rate-limit-suspended';
  }
  if (quotaPauseMs > delayMs) {
    delayMs = quotaPauseMs;
    reason = 'quota-pause';
  }
  if (failureMs > delayMs) {
    delayMs = failureMs;
    reason = 'failure-backoff';
  }
  return { delayMs, reason };
}

/** The next poll of a tracker as `cache.db` keeps it over a restart (PAN-7440). */
export interface KeptPoll {
  /** Null after a poll that low-data mode refused: it was not made, so the next start tries again. */
  nextPollAt: number | null;
  unchangedStreak: number;
  /** The configuration these polls belong to (`kept-polls.ts`). */
  mark?: string;
}

/**
 * How long a tracker still waits after a start, or null when it is polled at
 * once: configured otherwise, nothing cached, or already due. The wait after a failure and a rate-limit pause are part of
 * the kept time, so they can be longer than the tracker's `max`; no wait is
 * longer than `MAX_SUSPENSION_MS`. A time written "later than now" was written
 * before the clock was set back and says nothing.
 */
export function keptPollDelay(input: {
  kept: { data?: Partial<KeptPoll> | null; lastFetchedAt: string } | null;
  mark: string;
  hasRows: boolean;
  now: number;
}): { delayMs: number; unchangedStreak: number } | null {
  const { kept, mark, hasRows, now } = input;
  const nextPollAt = kept?.data?.nextPollAt;
  const unchangedStreak = kept?.data?.unchangedStreak;
  if (!kept || kept.data?.mark !== mark || !hasRows) return null;
  if (typeof nextPollAt !== 'number' || nextPollAt <= now || !(Date.parse(kept.lastFetchedAt) <= now)) return null;
  return {
    delayMs: Math.min(nextPollAt - now, MAX_SUSPENSION_MS),
    unchangedStreak: Number.isInteger(unchangedStreak) && unchangedStreak! > 0 ? unchangedStreak! : 0,
  };
}
