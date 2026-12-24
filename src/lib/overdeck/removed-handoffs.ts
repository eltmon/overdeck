/**
 * PAN-7121: why a failed handoff's conversation row was removed.
 *
 * In memory only, capped at 100 entries (oldest dropped first). The fork
 * pipeline and the conversation read route run in the same dashboard process,
 * so a poller that finds the row gone can still learn the reason. A dashboard
 * restart forgets it; the read route then answers 404.
 */
const MAX_REMOVED_HANDOFFS = 100;
const removed = new Map<string, { id: number; error: string }>();

export function rememberRemovedHandoff(entry: { id: number; name: string; error: string }): void {
  removed.delete(entry.name);
  removed.set(entry.name, { id: entry.id, error: entry.error });
  while (removed.size > MAX_REMOVED_HANDOFFS) {
    const oldest = removed.keys().next().value;
    if (oldest === undefined) break;
    removed.delete(oldest);
  }
}

/** The reason for a removed handoff, matched by name or, for an all-digits key, by its old id. */
export function removedHandoffError(key: string): string | null {
  const byName = removed.get(key);
  if (byName) return byName.error;
  if (!/^\d+$/.test(key)) return null;
  const id = Number(key);
  for (const entry of removed.values()) {
    if (entry.id === id) return entry.error;
  }
  return null;
}
