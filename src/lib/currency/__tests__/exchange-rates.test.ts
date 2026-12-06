import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExchangeRateSnapshot } from '@overdeck/contracts';

import { ensureFreshRates, readCachedRatesSync } from '../exchange-rates.js';

let dir: string;
let cachePath: string;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

const NOW = new Date('2026-12-04T00:00:00.000Z');
const now = () => NOW;

const freshBody = { base: 'USD', date: '2026-12-03', rates: { EUR: 0.92362, JPY: 160.35 } };

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'exchange-rates-'));
  cachePath = join(dir, 'exchange-rates.json');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function seedCache(cache: { snapshot: ExchangeRateSnapshot | null; lastAttemptAt: string | null; lastError: string | null }): void {
  writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
}

describe('ensureFreshRates — fresh cache (AC1)', () => {
  it('returns a cached snapshot under 24h old without fetching', async () => {
    const snapshot: ExchangeRateSnapshot = {
      base: 'USD',
      date: '2026-12-03',
      fetchedAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString(),
      rates: { EUR: 0.92362 },
    };
    seedCache({ snapshot, lastAttemptAt: null, lastError: null });
    const fetchMock = vi.fn();

    const result = await ensureFreshRates({ fetch: fetchMock, now, cachePath });

    expect(result).toEqual(snapshot);
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });
});

describe('ensureFreshRates — stale cache (AC2)', () => {
  it('fetches once and persists the new snapshot when the cache is 25h old', async () => {
    const staleSnapshot: ExchangeRateSnapshot = {
      base: 'USD',
      date: '2026-12-02',
      fetchedAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString(),
      rates: { EUR: 0.9 },
    };
    seedCache({ snapshot: staleSnapshot, lastAttemptAt: null, lastError: null });
    const fetchMock = vi.fn(async () => jsonResponse(freshBody));

    const result = await ensureFreshRates({ fetch: fetchMock, now, cachePath });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ base: 'USD', date: '2026-12-03', fetchedAt: NOW.toISOString(), rates: freshBody.rates });

    const persisted = JSON.parse(readFileSync(cachePath, 'utf8'));
    expect(persisted.snapshot).toEqual(result);
    expect(persisted.lastError).toBeNull();
  });

  it('fetches when there is no cache at all', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(freshBody));
    const result = await ensureFreshRates({ fetch: fetchMock, now, cachePath });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ base: 'USD', date: '2026-12-03', fetchedAt: NOW.toISOString(), rates: freshBody.rates });
  });
});

describe('ensureFreshRates — failure backoff (AC3)', () => {
  it('keeps the previous snapshot and records lastError when fetch rejects', async () => {
    const previous: ExchangeRateSnapshot = {
      base: 'USD',
      date: '2026-12-02',
      fetchedAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString(),
      rates: { EUR: 0.9 },
    };
    seedCache({ snapshot: previous, lastAttemptAt: null, lastError: null });
    const fetchMock = vi.fn(async () => {
      throw new Error('network down');
    });

    const result = await ensureFreshRates({ fetch: fetchMock, now, cachePath });

    expect(result).toEqual(previous);
    const persisted = JSON.parse(readFileSync(cachePath, 'utf8'));
    expect(persisted.snapshot).toEqual(previous);
    expect(persisted.lastError).toBe('network down');
    expect(persisted.lastAttemptAt).toBe(NOW.toISOString());
  });

  it('rejects a body with the wrong base currency and keeps the previous snapshot', async () => {
    const previous: ExchangeRateSnapshot = {
      base: 'USD',
      date: '2026-12-02',
      fetchedAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString(),
      rates: { EUR: 0.9 },
    };
    seedCache({ snapshot: previous, lastAttemptAt: null, lastError: null });
    const fetchMock = vi.fn(async () => jsonResponse({ base: 'EUR', date: '2026-12-03', rates: { USD: 1.08 } }));

    const result = await ensureFreshRates({ fetch: fetchMock, now, cachePath });

    expect(result).toEqual(previous);
    const persisted = JSON.parse(readFileSync(cachePath, 'utf8'));
    expect(persisted.lastError).toMatch(/base/i);
  });

  it('rejects a body with a non-positive rate and keeps the previous snapshot', async () => {
    const previous: ExchangeRateSnapshot = {
      base: 'USD',
      date: '2026-12-02',
      fetchedAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString(),
      rates: { EUR: 0.9 },
    };
    seedCache({ snapshot: previous, lastAttemptAt: null, lastError: null });
    const fetchMock = vi.fn(async () => jsonResponse({ base: 'USD', date: '2026-12-03', rates: { EUR: 0 } }));

    const result = await ensureFreshRates({ fetch: fetchMock, now, cachePath });

    expect(result).toEqual(previous);
  });

  it('does not retry within 1h of a failed attempt', async () => {
    seedCache({ snapshot: null, lastAttemptAt: new Date(NOW.getTime() - 30 * 60 * 1000).toISOString(), lastError: 'network down' });
    const fetchMock = vi.fn();

    const result = await ensureFreshRates({ fetch: fetchMock, now, cachePath });

    expect(result).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });
});

describe('ensureFreshRates — concurrency and timeout (AC4)', () => {
  it('shares one in-flight fetch between concurrent callers', async () => {
    // Resolve every call that was actually made (a dedupe bug would otherwise
    // leave a second, un-awaited fetch call's promise pending forever).
    const resolvers: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolvers.push(resolve); }));

    const first = ensureFreshRates({ fetch: fetchMock, now, cachePath });
    const second = ensureFreshRates({ fetch: fetchMock, now, cachePath });
    await vi.waitFor(() => expect(resolvers.length).toBeGreaterThan(0));
    resolvers.forEach((resolve) => resolve(jsonResponse(freshBody)));
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual(secondResult);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts the fetch after a 5s timeout and keeps the previous snapshot', async () => {
    let markCalled!: () => void;
    const called = new Promise<void>((resolve) => { markCalled = resolve; });
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
      markCalled();
    }));

    const resultPromise = ensureFreshRates({ fetch: fetchMock, now, cachePath });
    await called;
    await vi.advanceTimersByTimeAsync(5000);
    const result = await resultPromise;

    expect(result).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(readFileSync(cachePath, 'utf8'));
    expect(persisted.lastError).toBe('This operation was aborted');
  });
});

describe('readCachedRatesSync', () => {
  it('returns the cached snapshot', () => {
    const snapshot: ExchangeRateSnapshot = { base: 'USD', date: '2026-12-03', fetchedAt: NOW.toISOString(), rates: { EUR: 0.9 } };
    seedCache({ snapshot, lastAttemptAt: null, lastError: null });
    expect(readCachedRatesSync(cachePath)).toEqual(snapshot);
  });

  it('returns null when the cache file does not exist', () => {
    expect(readCachedRatesSync(join(dir, 'missing.json'))).toBeNull();
  });
});
