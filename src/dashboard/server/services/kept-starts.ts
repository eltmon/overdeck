/**
 * PAN-7440: work with an interval runs when it is due, not because Overdeck
 * started. The time and the result of its last run are kept over a restart
 * under one name, `starts` (`lib/kept-answers.ts`).
 *
 * The mark says whose value it is (a login, an address), not a state: another
 * owner gets nothing back. Only a run that happened is kept, never one that was
 * skipped, switched off or offline. Without a store, as in a peer dashboard,
 * nothing is kept and every start is a first start.
 */
import type { KeptAnswers } from '../../../lib/kept-answers.js';

let store: KeptAnswers<unknown> | null = null;

export function setKeptStarts(next: KeptAnswers<unknown> | null): void {
  store = next;
}

/** The caller checks the shape: the file can be from another version. */
export function keptStart<T>(key: string, mark: string): { value: T; at: number } | null {
  return (store?.get(key, mark) ?? null) as { value: T; at: number } | null;
}

export function keepStart(key: string, mark: string, value: unknown): void {
  store?.set(key, mark, value);
}

export function forgetStart(key: string): void {
  store?.delete(key);
}

/**
 * Until the run is due, but at least `bootDelayMs` and at most one interval. An
 * end in the future (the clock was set back) counts as no run at all.
 */
export function firstDelayMs({ lastEndAt, intervalMs, bootDelayMs, now }: {
  lastEndAt: number | null;
  intervalMs: number;
  bootDelayMs: number;
  now: number;
}): number {
  if (lastEndAt === null || lastEndAt > now) return bootDelayMs;
  return Math.max(bootDelayMs, Math.min(lastEndAt + intervalMs - now, intervalMs));
}
