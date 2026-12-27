/** PAN-4166: the rule for one value that both kinds of planning files share. */
import { isDeepStrictEqual } from 'node:util';

export type Side = 'local' | 'upstream';

/** One file at the common base, on local, and on upstream; null where it does not exist. */
export interface PlanFileVersions {
  readonly base: string | null;
  readonly local: string | null;
  readonly upstream: string | null;
  /** What `read` makes of each version that a side had since the base, oldest first. Reads one file at a time. */
  readonly history: <T>(side: Side, read: (text: string | null) => T) => Promise<T[]>;
}

export type Combined<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string; /** The same for the operator: no file names and no git terms. */ readonly plain: string };

export const taken = <T>(value: T): Combined<T> => ({ ok: true, value });
export const refused = (reason: string, plain: string): Combined<never> => ({ ok: false, reason, plain });

export interface ValueVersions<T> {
  readonly base: T;
  readonly local: T;
  readonly upstream: T;
  /** The values each side had since the base, oldest first. */
  readonly earlier: Readonly<Record<Side, readonly T[]>>;
}

/** Whether the side had `value` after it first changed the base, so that what it has now is the later decision. */
function movedOnFrom<T>(value: T, base: T, earlier: readonly T[]): boolean {
  const first = earlier.findIndex((known) => !isDeepStrictEqual(known, base));
  return first >= 0 && earlier.slice(first).some((known) => isDeepStrictEqual(known, value));
}

/**
 * The value that both sides agree on, or null when they made two different changes.
 *
 * The side that changed the base wins. But commits also reach upstream under
 * another sha, in a squash merge for example. Then git's base is too old: an
 * entry that local added, upstream received and local removed again would look
 * like one that upstream added. So a side that still has what the other moved
 * on from has made no decision of its own.
 */
export function decide<T>({ base, local, upstream, earlier }: ValueVersions<T>): { readonly value: T } | null {
  if (isDeepStrictEqual(local, upstream)) return { value: upstream };
  const localIsLater = movedOnFrom(upstream, base, earlier.local);
  const upstreamIsLater = movedOnFrom(local, base, earlier.upstream);
  if (localIsLater !== upstreamIsLater) return { value: localIsLater ? local : upstream };
  if (localIsLater) return null;
  if (isDeepStrictEqual(local, base)) return { value: upstream };
  if (isDeepStrictEqual(upstream, base)) return { value: local };
  return null;
}
