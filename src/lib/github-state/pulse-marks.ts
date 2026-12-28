/**
 * PAN-7683: how a short answer of the pulse proves that nothing happened to the
 * pull requests of a repository. A whole answer leaves a mark: the pull request
 * that changed last. When none is open and the newest one is still the same, both
 * known lists are right.
 *
 * The mark is kept beside the store and not derived from it, because the store
 * forgets finished pull requests after 7 days. An answer that lacks a part proves
 * nothing: a part that GitHub left out is not "none".
 */
import type { NewestPullRequest, PulseAnswer } from './pulse.js';

/** `newest` is null for a repository that has no pull request. */
export interface PulseMark { newest: NewestPullRequest | null }

/** Null when the answer lacks one of the lists, so nothing can be compared with it. */
export function markOf({ open, finished }: PulseAnswer): PulseMark | null {
  if (!open || !finished) return null;
  const rows = [...open.prs, ...finished].map(({ facts: { number, updatedAt } }) => ({ number, updatedAt }));
  if (rows.some(({ updatedAt }) => !updatedAt)) return null;
  const newest = rows.reduce<NewestPullRequest | null>((best, { number, updatedAt }) => (best && Date.parse(best.updatedAt) >= Date.parse(updatedAt!) ? best : { number, updatedAt: updatedAt! }), null);
  return { newest };
}

/** Whether no pull request is open and none changed since the mark. */
export function confirms(mark: PulseMark | null, { newest, openCount }: PulseAnswer): boolean {
  return mark !== null && openCount === 0 && newest !== undefined
    && newest?.number === mark.newest?.number && newest?.updatedAt === mark.newest?.updatedAt;
}
