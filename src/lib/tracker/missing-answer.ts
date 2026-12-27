/**
 * PAN-7396: "the tracker was not asked, or did not answer", for errors that a
 * tracker client or a retry helper has wrapped. `isNoAnswer` knows the paused
 * errors only at the top of the chain, and a wrapper's `status: 0` hides a
 * connection failure below it.
 *
 * Such an error is unknown: never open, closed or "not found", and not
 * something to remember about the issue.
 */
import { isNoAnswer } from '../github-quota/no-answer.js';
import { isServerAnswer } from '../network/failure.js';
import { NetworkPausedError } from '../network/network-call.js';

const MAX_DEPTH = 6;

export function* causesOf(error: unknown): Generator<object> {
  let current = error;
  for (let depth = 0; depth < MAX_DEPTH && current !== null && typeof current === 'object'; depth += 1) {
    yield current;
    current = (current as { cause?: unknown }).cause;
  }
}

/** A read that ran into one of our own limits: `Effect.timeout`, `withRequestLimit`. */
function isTimeLimit(error: object): boolean {
  const { _tag, name } = error as { _tag?: unknown; name?: unknown };
  return _tag === 'TimeoutError' || name === 'RequestTimeLimitError';
}

export function trackerGaveNoAnswer(error: unknown): boolean {
  const chain = [...causesOf(error)];
  // A pause carries `until`, also when the refusal behind it was an answer.
  if (chain.some((link) => askAgainAt(link) !== null && isNoAnswer(link))) return true;
  if (isServerAnswer(error)) return false;
  return chain.some((link) => isTimeLimit(link) || isNoAnswer(link));
}

/** When to ask again (ms) if Overdeck itself kept this call back, for low-data mode or the limit of its looks. It says nothing about the host. */
export function ownRefusalUntil(error: unknown): number | null {
  for (const link of causesOf(error)) if (link instanceof NetworkPausedError && (link.reason === 'low-data' || link.reason === 'budget')) return Date.parse(link.until);
  return null;
}

/** When to ask again (ms) if low-data mode alone kept this call back, else null. It says nothing about the host. */
export function lowDataRefusalUntil(error: unknown): number | null {
  for (const link of causesOf(error)) if (link instanceof NetworkPausedError && link.reason === 'low-data') return Date.parse(link.until);
  return null;
}

/** When the door that refused the call takes the next one (ms), or null when it did not say. */
export function askAgainAt(error: unknown): number | null {
  for (const link of causesOf(error)) {
    const until = Date.parse(String((link as { until?: unknown }).until ?? ''));
    if (Number.isFinite(until)) return until;
  }
  return null;
}

/** Doubles from `firstMs` for each failure in a row, up to `maxMs`, spread by 20 % so trackers do not ask in step. */
export function noAnswerBackoffMs(failures: number, limits: { firstMs: number; maxMs: number }, random: () => number = Math.random): number {
  const wait = Math.min(limits.firstMs * 2 ** Math.max(0, failures - 1), limits.maxMs);
  return Math.round(wait * (0.8 + random() * 0.4));
}
