/**
 * PAN-5966: the UAT generations a promote is merging right now, in this
 * process. Promote, the reconciler, cleanup and the void verb all run in the
 * dashboard server, so an in-process set keeps them apart while a promote runs:
 *
 * - `promoteUatGeneration` marks the generation for its whole run;
 * - the reconciler neither stamps nor invalidates a marked generation, so a
 *   polyrepo member whose repos already landed cannot void it mid-promote;
 * - cleanup never reaps a marked generation;
 * - void refuses a marked generation, so promote's final `promoted` write can
 *   never overwrite a void.
 *
 * PAN-5995: the set does not survive a restart, so the same four sites also
 * honor the durable record, {@link isUatGenerationPartiallyPromoted}: a
 * generation with a repo stamped `promoted_at` but not finalized is never
 * invalidated, superseded, voided or reaped. The retried promote finishes it,
 * skipping every repo already stamped. The one exit besides finishing is the
 * operator's `pan merge void <gen> --abandon-partial --reason <text>`.
 *
 * A leaf module (type-only imports) so every one of those can import it without a cycle.
 */
import type { UatGeneration } from '../overdeck/merge-types.js';

const promoting = new Set<string>();

export function isUatGenerationPromoting(name: string): boolean {
  return promoting.has(name);
}

/**
 * Run `work` with `name` marked as promoting. Two runs for one name never
 * overlap: a second call throws, so the first run's mark stays set until it
 * finishes (callers check `isUatGenerationPromoting` first and refuse).
 */
export async function withUatGenerationPromoting<T>(name: string, work: () => Promise<T>): Promise<T> {
  if (promoting.has(name)) throw new Error(`${name} is already being merged to main`);
  promoting.add(name);
  try {
    return await work();
  } finally {
    promoting.delete(name);
  }
}

/** PAN-5995: what the board and the reconciler log say about a partially promoted generation. */
export const PARTIALLY_PROMOTED_REASON = 'partially promoted: resume promote';

/**
 * PAN-5995: a promote published at least one member repo (`promoted_at` is
 * stamped) but never wrote the final `promoted` status. That covers both a
 * promote cut off between repos and one cut off after its last repo but before
 * finalizing. The stamps are durable, so this holds across a restart that
 * empties the in-process promoting set. Only polyrepo generations persist
 * per-repo stamps; a monorepo generation is never partially promoted.
 *
 * An `invalidated` row is not: every writer refuses to invalidate a partially
 * promoted row, so the only way one becomes `invalidated` is the operator's
 * `--abandon-partial`. Abandoned, it is terminal: the assembly hold lifts,
 * cleanup reaps its `uat/*` branches and worktrees, and its `promoted_at`
 * stamps stay as the record of what landed.
 */
export function isUatGenerationPartiallyPromoted(gen: Pick<UatGeneration, 'status' | 'repos'>): boolean {
  return gen.status !== 'promoted' && gen.status !== 'invalidated' && (gen.repos ?? []).some((repo) => !!repo.promotedAt);
}
