/**
 * ECB reference exchange rates, base USD, fetched and cached server-side
 * (PAN-6010). `ensureFreshRates()` is the async entry point: a snapshot
 * under 24h old is returned with no fetch; a failed fetch backs off for 1h
 * before the next attempt. `readCachedRatesSync()` is the one synchronous
 * reader — used by the CLI and the display route, via `display.ts` — there
 * is no async twin. Never fetched while the display currency is USD (the
 * callers decide that; this module only fetches when asked).
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { ExchangeRateSnapshot } from '@overdeck/contracts';

import { getOverdeckHome } from '../paths.js';
import { NetworkPausedError } from '../network/network-call.js';
import { networkFetch } from '../network/outbound.js';

export const RATES_URL = 'https://api.frankfurter.dev/v1/latest?base=USD';

const FRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_BACKOFF_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;

interface RatesCacheFile {
  readonly snapshot: ExchangeRateSnapshot | null;
  readonly lastAttemptAt: string | null;
  readonly lastError: string | null;
}

const EMPTY_CACHE: RatesCacheFile = { snapshot: null, lastAttemptAt: null, lastError: null };

export interface EnsureFreshRatesDeps {
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  readonly cachePath?: string;
}

export function ratesCachePath(): string {
  return join(getOverdeckHome(), 'cache', 'exchange-rates.json');
}

function parseCacheFile(text: string): RatesCacheFile {
  const parsed = JSON.parse(text) as Partial<RatesCacheFile>;
  return {
    snapshot: parsed.snapshot ?? null,
    lastAttemptAt: parsed.lastAttemptAt ?? null,
    lastError: parsed.lastError ?? null,
  };
}

/** The one synchronous reader — the CLI and the display route never fetch, only read. */
export function readCachedRatesSync(cachePath: string = ratesCachePath()): ExchangeRateSnapshot | null {
  try {
    return parseCacheFile(readFileSync(cachePath, 'utf8')).snapshot;
  } catch {
    return null;
  }
}

async function readCacheFile(cachePath: string): Promise<RatesCacheFile> {
  try {
    return parseCacheFile(await readFile(cachePath, 'utf8'));
  } catch {
    return EMPTY_CACHE;
  }
}

async function writeCacheFile(cachePath: string, cache: RatesCacheFile): Promise<void> {
  await mkdir(dirname(cachePath), { recursive: true });
  const tmpPath = `${cachePath}.tmp`;
  await writeFile(tmpPath, JSON.stringify(cache), 'utf8');
  await rename(tmpPath, cachePath);
}

function isFiniteRates(value: unknown): value is Record<string, number> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((rate) => typeof rate === 'number' && Number.isFinite(rate) && rate > 0)
  );
}

function parseRatesResponse(body: unknown, now: () => Date): ExchangeRateSnapshot {
  if (typeof body !== 'object' || body === null) throw new Error('exchange-rates: malformed response body');
  const { base, date, rates } = body as Record<string, unknown>;
  if (base !== 'USD') throw new Error(`exchange-rates: unexpected base currency ${String(base)}`);
  if (typeof date !== 'string' || date === '') throw new Error('exchange-rates: missing date');
  if (!isFiniteRates(rates)) throw new Error('exchange-rates: invalid rates');
  return { base: 'USD', date, fetchedAt: now().toISOString(), rates };
}

async function fetchSnapshot(fetchImpl: typeof fetch, now: () => Date): Promise<ExchangeRateSnapshot> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await networkFetch(RATES_URL, { signal: controller.signal }, { fetchImpl });
    if (!response.ok) throw new Error(`exchange-rates: HTTP ${response.status}`);
    return parseRatesResponse(await response.json(), now);
  } finally {
    clearTimeout(timeout);
  }
}

let pending: Promise<ExchangeRateSnapshot | null> | null = null;

async function runEnsureFreshRates(deps: EnsureFreshRatesDeps): Promise<ExchangeRateSnapshot | null> {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const cachePath = deps.cachePath ?? ratesCachePath();

  const cache = await readCacheFile(cachePath);
  const nowMs = now().getTime();

  if (cache.snapshot && nowMs - new Date(cache.snapshot.fetchedAt).getTime() < FRESH_MS) {
    return cache.snapshot;
  }
  if (cache.lastAttemptAt && nowMs - new Date(cache.lastAttemptAt).getTime() < RETRY_BACKOFF_MS) {
    return cache.snapshot;
  }

  const attemptAt = now().toISOString();
  try {
    const snapshot = await fetchSnapshot(fetchImpl, now);
    await writeCacheFile(cachePath, { snapshot, lastAttemptAt: attemptAt, lastError: null });
    return snapshot;
  } catch (error) {
    // PAN-7396: not sent (offline or low-data mode) is no attempt, so the next caller may try.
    if (error instanceof NetworkPausedError) return cache.snapshot;
    await writeCacheFile(cachePath, {
      snapshot: cache.snapshot,
      lastAttemptAt: attemptAt,
      lastError: error instanceof Error ? error.message : String(error),
    });
    return cache.snapshot;
  }
}

/** Refreshes the rates cache when stale, respecting the 1h failure backoff. Never throws. */
export function ensureFreshRates(deps: EnsureFreshRatesDeps = {}): Promise<ExchangeRateSnapshot | null> {
  if (pending) return pending;
  pending = runEnsureFreshRates(deps).finally(() => {
    pending = null;
  });
  return pending;
}
