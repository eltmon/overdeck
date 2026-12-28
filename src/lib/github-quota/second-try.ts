/**
 * PAN-7668: a look that the limit refused is made once more, at the time that the refusal named and up to 5 seconds
 * later, so that all who were told the same time do not come in the same second. Never a third time: after a second
 * refusal its caller waits for its next turn, or there would be no limit. Only what was never there since the start is
 * tried at each time that a refusal names, until it is there (PAN-7499): a refused look sends nothing.
 *
 * Meanwhile the caller shows what it knew last. The door does not hold the call instead: what stands behind the call would
 * be held too, such as the events that wait for the list of the tickets.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { causesOf } from '../tracker/missing-answer.js';
import { NetworkPausedError } from '../network/network-call.js';

export const SECOND_TRY_SPREAD_MS = 5_000;

/** What a second try starts, such as a timer, may live longer than the try. */
const TRY_ENDS_MS = 60_000;

const trying = new AsyncLocalStorage<{ until: number }>();
const waiting = new Map<string, { at: number; timer: NodeJS.Timeout }>();

/** Until when the limit for looks refused this (ms). Null when it was not the limit. */
export function limitRefusedUntil(error: unknown): number | null {
  for (const link of causesOf(error)) if (link instanceof NetworkPausedError && link.reason === 'budget') return Date.parse(link.until);
  return null;
}

/** When to ask once more (ms). Null when it was not the limit that refused, or when this was the second try. */
export function secondTryAt(error: unknown, random: () => number = Math.random, untilThere = false): number | null {
  const until = limitRefusedUntil(error);
  if (until === null || (!untilThere && (trying.getStore()?.until ?? 0) > Date.now())) return null;
  return Math.max(Date.now(), until) + Math.round(random() * SECOND_TRY_SPREAD_MS);
}

/** Runs `run` at that time, once for each `key` that waits, and says when. Null when there is no second try. */
export function askOnceMore(key: string, error: unknown, run: () => unknown, { untilThere = false }: { untilThere?: boolean } = {}): number | null {
  const at = secondTryAt(error, undefined, untilThere);
  if (at === null) return null;
  const same = waiting.get(key);
  if (same) return same.at;
  const timer = setTimeout(() => {
    waiting.delete(key);
    trying.run({ until: Date.now() + TRY_ENDS_MS }, () => {
      void Promise.resolve().then(run).catch((failure: unknown) => {
        console.warn(`[github-budget] the second try of ${key} failed:`, failure instanceof Error ? failure.message : String(failure));
      });
    });
  }, at - Date.now());
  timer.unref?.();
  waiting.set(key, { at, timer });
  return at;
}

export function resetSecondTriesForTests(): void {
  for (const { timer } of waiting.values()) clearTimeout(timer);
  waiting.clear();
}
