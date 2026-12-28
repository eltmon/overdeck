/**
 * PAN-7682: in which order projects that were never read come, and when one that nobody looks at may begin. For the
 * details plan and for the ticket poller. Rules only. docs/GITHUB-STATE.md, "The check plan".
 */

/** `open`: a page shows it. `work`: work goes on in it. `rest`: all others. */
export type DetailsRank = 'open' | 'work' | 'rest';
const RANKS: readonly DetailsRank[] = ['open', 'work', 'rest'];

/** So many projects that were never read have room in a start together, so none of them waits. */
export const FEW_COLD = 3;
/** A list takes 2 places for looks, and a project that opens next needs 6: tickets, pipeline lists and CI. */
export const REST_NEEDS_FREE = 8;
/** After this time without a turn one of the rest goes anyway. */
export const REST_WAITS_MS = 5 * 60_000;

/** `free`: the places for looks that are free now, or null without a limit. */
export function hasRoom(free: number | null): boolean {
  return free === null || free >= REST_NEEDS_FREE;
}

/** Whether one of the rest may begin. `lastTurnMs`: when the last one did, at first the start. */
export function mayBegin(free: number | null, lastTurnMs: number, nowMs: number): boolean {
  // Before the last turn: the clock was set back.
  return hasRoom(free) || nowMs < lastTurnMs || nowMs - lastTurnMs >= REST_WAITS_MS;
}

/** Within a rank the order stays. */
export function bestFirst<T>(items: readonly T[], rankOf: (item: T) => DetailsRank): T[] {
  return items.map((item) => ({ item, rank: RANKS.indexOf(rankOf(item)) })).sort((a, b) => a.rank - b.rank).map(({ item }) => item);
}
