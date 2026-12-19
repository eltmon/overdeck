/**
 * PAN-6440: scanPendingInputs results by transcript path, valid while (size, mtimeMs) match.
 * The enrichment poller rescans the same transcripts every few seconds, and each scan parses up to
 * 512 KB. Values are stored and returned as structured clones, so a caller can change its copy.
 * Generic, so it imports nothing from agent-enrichment.ts. At most 512 entries (LRU).
 * PAN-6682: carry state for AskUserQuestions from before the scan window lives in its own
 * (path, ino, offset) memo in src/lib/pending-input-window.ts, not here.
 */
const MAX_ENTRIES = 512;
interface Entry { size: number; mtimeMs: number; value: unknown }
const cache = new Map<string, Entry>();

export function getCachedScan<T>(path: string, size: number, mtimeMs: number): T | null {
  const hit = cache.get(path);
  if (!hit || hit.size !== size || hit.mtimeMs !== mtimeMs) return null;
  cache.delete(path);
  cache.set(path, hit); // most recently used last
  return structuredClone(hit.value) as T;
}

export function setCachedScan<T>(path: string, size: number, mtimeMs: number, value: T): void {
  cache.delete(path);
  cache.set(path, { size, mtimeMs, value: structuredClone(value) });
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function _resetPendingInputsCacheForTests(): void { cache.clear(); }
