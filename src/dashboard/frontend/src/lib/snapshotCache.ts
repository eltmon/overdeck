/**
 * Client-side snapshot cache (PAN-437)
 *
 * Persists the DashboardSnapshot to localStorage so the UI can render
 * immediately on page load — before the WebSocket connects and the server
 * returns a fresh snapshot.
 *
 * Cache key is versioned so old incompatible snapshots are silently ignored.
 * If localStorage quota is exceeded, the issues array is stripped and retried;
 * the entry records that (`issuesStripped`, PAN-6156 D-4) so a caller never
 * mistakes a stripped empty issue list for a genuinely empty one. An entry
 * saved before this change has no flag: `loadSnapshotCacheEntry` treats a
 * flagless entry with zero issues as stripped too (D-6), since a real
 * zero-issue cache is rare and costs only a loading state until the next
 * bootstrap.
 */

import type { DashboardSnapshot } from '@overdeck/contracts'

const CACHE_KEY = 'pan-snapshot-cache-v1'

interface CacheEntry {
  data: DashboardSnapshot
  timestamp: string
  issuesStripped?: boolean
}

function serialize(snapshot: DashboardSnapshot, issuesStripped = false): string {
  return JSON.stringify({ data: snapshot, timestamp: new Date().toISOString(), issuesStripped } satisfies CacheEntry)
}

/**
 * Save a DashboardSnapshot to localStorage.
 * On QuotaExceededError, retries with the issues array stripped.
 */
export function saveSnapshotToCache(snapshot: DashboardSnapshot): void {
  try {
    localStorage.setItem(CACHE_KEY, serialize(snapshot))
  } catch (err) {
    // Retry with issues stripped if quota was exceeded
    const isQuotaError =
      (err instanceof DOMException || err instanceof Error) &&
      (err as Error).name === 'QuotaExceededError'
    if (isQuotaError) {
      try {
        const stripped: DashboardSnapshot = { ...snapshot, issues: [] }
        localStorage.setItem(CACHE_KEY, serialize(stripped, true))
      } catch {
        // localStorage genuinely full or unavailable — ignore
      }
    }
    // localStorage may be unavailable (private browsing) — ignore
  }
}

/**
 * Load the cached snapshot with the ISO time it was saved (the degraded-mode
 * banner's "showing data from HH:MM" before any bootstrap, PAN-4279).
 * Returns null if not found, corrupt, or from an incompatible schema version.
 */
export function loadSnapshotCacheEntry(): (CacheEntry & { issuesStripped: boolean }) | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return null

    const entry = JSON.parse(raw) as CacheEntry
    if (entry?.data?.sequence == null || typeof entry.timestamp !== 'string') return null

    const issuesStripped =
      entry.issuesStripped === true ||
      (entry.issuesStripped === undefined && Array.isArray(entry.data.issues) && entry.data.issues.length === 0)

    return { ...entry, issuesStripped }
  } catch {
    return null
  }
}

/**
 * Load a DashboardSnapshot from localStorage.
 * Returns null if not found, corrupt, or from an incompatible schema version.
 */
export function loadSnapshotFromCache(): DashboardSnapshot | null {
  return loadSnapshotCacheEntry()?.data ?? null
}

/**
 * Clear the cached snapshot (e.g., on logout or reset).
 */
export function clearSnapshotCache(): void {
  try {
    localStorage.removeItem(CACHE_KEY)
  } catch {
    // ignore
  }
}
