/** PAN-4166: the three-way rule that both kinds of planning files share. */
import { isDeepStrictEqual } from 'node:util';

/** One file at the common base, on local, and on upstream; null where it does not exist. */
export interface PlanFileVersions {
  readonly base: string | null;
  readonly local: string | null;
  readonly upstream: string | null;
}

export type Combined<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export const taken = <T>(value: T): Combined<T> => ({ ok: true, value });
export const refused = (reason: string): Combined<never> => ({ ok: false, reason });

/** The side that changed a value wins; two different changes are undecided. */
export function pick<T>(base: T, one: T, other: T): { readonly value: T } | null {
  if (isDeepStrictEqual(one, other) || isDeepStrictEqual(one, base)) return { value: other };
  if (isDeepStrictEqual(other, base)) return { value: one };
  return null;
}
