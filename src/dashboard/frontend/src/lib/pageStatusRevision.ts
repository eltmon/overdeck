/**
 * Which shared answer a cached status came from (PAN-8290).
 *
 * Two answers of the server are ordered by their `revision`, not by time: it goes
 * up with every change, so an answer with a higher one is never older. The date of
 * a cache entry cannot say this, because the first answers of a page are dated by
 * their arrival and a later one by `askedAt - age`, which can be too early.
 *
 * The revision is kept beside the data, with the data object as key. A click or a
 * changed answer of the status's own route puts another object into the cache,
 * which has no revision, so the time rule applies to it again.
 */
const revisions = new WeakMap<object, number>();

const isObject = (data: unknown): data is object => typeof data === 'object' && data !== null;

/** `data` came from the shared answer with this revision. */
export function markPageStatusRevision(data: unknown, revision: number): void {
  if (isObject(data)) revisions.set(data, revision);
}

/** Undefined: the page read or set it itself. */
export function pageStatusRevisionOf(data: unknown): number | undefined {
  return isObject(data) ? revisions.get(data) : undefined;
}
