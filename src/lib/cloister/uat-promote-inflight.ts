/**
 * PAN-5966: the UAT generations a promote is merging right now, in this
 * process. Promote, the reconciler, cleanup and the void verb all run in the
 * dashboard server, so an in-process set is enough to keep them apart:
 *
 * - `promoteUatGeneration` marks the generation for its whole run;
 * - the reconciler neither stamps nor invalidates a marked generation, so a
 *   polyrepo member whose repos already landed cannot void it mid-promote;
 * - cleanup never reaps a marked generation;
 * - void refuses a marked generation, so promote's final `promoted` write can
 *   never overwrite a void.
 *
 * A leaf module (no imports) so every one of those can import it without a cycle.
 */
const promoting = new Set<string>();

export function isUatGenerationPromoting(name: string): boolean {
  return promoting.has(name);
}

/** Run `work` with `name` marked as promoting. A nested mark for the same name is a no-op. */
export async function withUatGenerationPromoting<T>(name: string, work: () => Promise<T>): Promise<T> {
  if (promoting.has(name)) return work();
  promoting.add(name);
  try {
    return await work();
  } finally {
    promoting.delete(name);
  }
}
