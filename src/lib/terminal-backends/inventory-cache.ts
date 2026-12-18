/**
 * The live-agent inventory's short cache (PAN-6441 FR-1).
 *
 * The deacon, Cloister and host hygiene loops read the inventory about eleven
 * times a minute, mostly in bursts on the same 60 s tick. One read is shared
 * by concurrent callers (single-flight) and kept for 2.5 s. An unreadable
 * (`null`) inventory is never kept: the next caller asks the backend again.
 *
 * This module imports nothing, so `src/lib/tmux.ts` and the backends can call
 * {@link invalidateLiveAgentInventoryCache} when they create or kill a session
 * without closing an import cycle through `inventory.ts → launch.ts`.
 * Invalidation also discards a read that is in flight, so a read that started
 * before a spawn or a kill can never be stored after it.
 */

const DEFAULT_INVENTORY_CACHE_TTL_MS = 2_500;

let cached: { readonly value: unknown; readonly expiresAt: number } | null = null;
let inFlight: Promise<unknown> | null = null;
let generation = 0;

/**
 * The cache lifetime: `OVERDECK_INVENTORY_CACHE_MS` when set (0 turns caching
 * off), else 2.5 s. Under Vitest the default is 0, so suites that swap the
 * backend mock between cases never see a previous case's inventory; the cache
 * tests opt in through the variable.
 */
export function inventoryCacheTtlMs(): number {
  const raw = process.env.OVERDECK_INVENTORY_CACHE_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return process.env.VITEST ? 0 : DEFAULT_INVENTORY_CACHE_TTL_MS;
}

/** Forget the cached inventory and any read in flight; the next caller reads the backend. */
export function invalidateLiveAgentInventoryCache(): void {
  generation += 1;
  cached = null;
  inFlight = null;
}

/**
 * Serve `read()` through the cache: a fresh cached value, else the read in
 * flight, else a new read. Only a non-null result is stored, and only when no
 * invalidation happened while it ran.
 */
export function readThroughInventoryCache<T>(read: () => Promise<T | null>): Promise<T | null> {
  const ttlMs = inventoryCacheTtlMs();
  if (ttlMs === 0) return read();
  if (cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.value as T);
  if (inFlight) return inFlight as Promise<T | null>;
  const startedIn = generation;
  const run: Promise<T | null> = read()
    .then((result) => {
      if (result !== null && startedIn === generation) {
        cached = { value: result, expiresAt: Date.now() + ttlMs };
      }
      return result;
    })
    .finally(() => {
      if (inFlight === run) inFlight = null;
    });
  inFlight = run;
  return run;
}

/** Bumped on every invalidation; a holder of an older inventory knows to re-read. */
export function inventoryCacheGeneration(): number {
  return generation;
}
