/**
 * Per-project reads for routes the UI polls (PAN-7164).
 *
 * A browser has six connections per host over HTTP/1.1, so one project whose
 * read never answers must not hold a polled request open: on 2026-12-23 two
 * such requests took all six and no message could be sent.
 *
 * `createLastGoodReader` gives each key one load at a time. A caller waits at
 * most `waitMs` after that load started, then gets the last good value and
 * `stale`. A load that answers late still replaces the last good value. One
 * that does not answer within `limitMs` is given up and logged, so the next
 * caller starts a new one.
 */
import { settleWithin } from '../../../lib/time-limit.js';

/** Less than the shortest poll of these routes (10 s), so polls never pile up. */
export const ROUTE_WAIT_MS = 4_000;
/** Longer than the forge listings' own 60 s limits, which name the exact read in the log. */
export const PROJECT_LOAD_LIMIT_MS = 90_000;

/** The mark on an answer that is not from a finished load. `since` is when its data was read; null when there is none. */
export interface StaleMark {
  readonly since: string | null;
}

export interface LastGoodAnswer<V> {
  readonly value: V | undefined;
  readonly stale?: StaleMark;
}

interface Slot<V> {
  good?: { readonly value: V; readonly at: number };
  load?: { readonly done: Promise<boolean>; readonly startedAt: number };
}

export function createLastGoodReader<V>(
  step: string,
  { waitMs = ROUTE_WAIT_MS, limitMs = PROJECT_LOAD_LIMIT_MS, maxKeys = 200 }: { waitMs?: number; limitMs?: number; maxKeys?: number } = {},
) {
  const slots = new Map<string, Slot<V>>();

  /** Resolves true when the load gave a new good value; never rejects. */
  async function run(label: string, slot: Slot<V>, read: () => Promise<V>): Promise<boolean> {
    try {
      const value = await settleWithin(read(), limitMs, () => new Error(`no answer within ${limitMs / 1000} s`));
      slot.good = { value, at: Date.now() };
      return true;
    } catch (error) {
      console.warn(`[last-good-read] ${step} for ${label} failed: ${error instanceof Error ? error.message : String(error)}; serving the last good data`);
      return false;
    } finally {
      slot.load = undefined;
    }
  }

  /** `label` names the project in the log when `key` holds more than that. */
  return async function readLastGood(key: string, read: () => Promise<V>, label = key): Promise<LastGoodAnswer<V>> {
    const slot = slots.get(key) ?? {};
    // Newest last, so the oldest key is the one dropped.
    slots.delete(key);
    slots.set(key, slot);
    if (slots.size > maxKeys) slots.delete(slots.keys().next().value!);

    if (!slot.load) {
      const startedAt = Date.now();
      // `run` clears `slot.load` only after an await, so this assignment comes first.
      slot.load = { startedAt, done: Promise.resolve().then(() => run(label, slot, read)) };
    }
    const { done, startedAt } = slot.load;
    const left = Math.max(0, startedAt + waitMs - Date.now());
    const fresh = await settleWithin(done, left, () => new Error('still loading')).catch(() => false);
    if (fresh) return { value: slot.good?.value };
    return { value: slot.good?.value, stale: { since: slot.good ? new Date(slot.good.at).toISOString() : null } };
  };
}
