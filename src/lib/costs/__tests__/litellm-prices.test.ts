import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LITELLM_PRICES_URL,
  ensureLiteLlmPrices,
  loadLiteLlmPrices,
  lookupLiteLlmPrice,
  resetLiteLlmPricesForTests,
} from '../litellm-prices.js';

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-05T12:00:00.000Z');

const BODY = {
  sample_spec: { input_cost_per_token: 1, output_cost_per_token: 1 },
  'future-model': { input_cost_per_token: 0.000003, output_cost_per_token: 0.000015, cache_read_input_token_cost: 0.0000003 },
  'xai/grok-9': { input_cost_per_token: 0.000002, output_cost_per_token: 0.00001 },
  'openrouter/vendor/deep-1': { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
  'embedding-only': { input_cost_per_token: 0.0000001 },
};

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

let dir: string;
let cachePath: string;

beforeEach(() => {
  resetLiteLlmPricesForTests();
  dir = mkdtempSync(join(tmpdir(), 'pan-6056-litellm-'));
  cachePath = join(dir, 'cache', 'litellm-prices.json');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetLiteLlmPricesForTests();
  rmSync(dir, { recursive: true, force: true });
});

function writeCache(fetchedAtMs: number, models: Record<string, unknown>): void {
  mkdirSync(join(dir, 'cache'), { recursive: true });
  writeFileSync(cachePath, JSON.stringify({ fetchedAt: new Date(fetchedAtMs).toISOString(), models }));
}

describe('ensureLiteLlmPrices', () => {
  it('does not fetch while the cache is under 24 h old and fetches once after', async () => {
    writeCache(NOW - 23 * HOUR, { 'cached-model': { input: 1, output: 2 } });
    const fetchMock = vi.fn(async () => okResponse(BODY));

    await ensureLiteLlmPrices(NOW, { fetch: fetchMock as unknown as typeof fetch, cachePath });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lookupLiteLlmPrice('cached-model')).toEqual({ input: 1, output: 2 });

    await ensureLiteLlmPrices(NOW + 2 * HOUR, { fetch: fetchMock as unknown as typeof fetch, cachePath });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(LITELLM_PRICES_URL, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(lookupLiteLlmPrice('future-model')).toEqual({ input: 3, output: 15, cacheRead: 0.3 });
  });

  it('writes the converted table to the cache file atomically', async () => {
    await ensureLiteLlmPrices(NOW, { fetch: (async () => okResponse(BODY)) as unknown as typeof fetch, cachePath });
    const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as { fetchedAt: string; models: Record<string, unknown> };
    expect(cached.fetchedAt).toBe(new Date(NOW).toISOString());
    expect(cached.models['future-model']).toEqual({ input: 3, output: 15, cacheRead: 0.3 });
    expect(cached.models['sample_spec']).toBeUndefined();
    expect(cached.models['embedding-only']).toBeUndefined();
    expect(existsSync(`${cachePath}.tmp`)).toBe(false);
  });

  it('keeps the previous table after a failure and waits 60 s before retrying', async () => {
    writeCache(NOW - 25 * HOUR, { 'cached-model': { input: 1, output: 2 } });
    const failing = vi.fn(async () => new Response('nope', { status: 503 }));

    await ensureLiteLlmPrices(NOW, { fetch: failing as unknown as typeof fetch, cachePath });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(lookupLiteLlmPrice('cached-model')).toEqual({ input: 1, output: 2 });

    await ensureLiteLlmPrices(NOW + 59_000, { fetch: failing as unknown as typeof fetch, cachePath });
    expect(failing).toHaveBeenCalledTimes(1);

    await ensureLiteLlmPrices(NOW + 61_000, { fetch: failing as unknown as typeof fetch, cachePath });
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('aborts a fetch that never resolves after 10 s and leaves the model unpriced', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let signal: AbortSignal | undefined;
    let markCalled!: () => void;
    const called = new Promise<void>((resolve) => { markCalled = resolve; });
    const hanging = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      markCalled();
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    });

    const done = ensureLiteLlmPrices(NOW, { fetch: hanging as unknown as typeof fetch, cachePath });
    await called;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(signal?.aborted).toBe(true);
    expect(lookupLiteLlmPrice('future-model')).toBeNull();
  });

  it('shares one attempt between concurrent callers', async () => {
    const fetchMock = vi.fn(async () => okResponse(BODY));
    await Promise.all([
      ensureLiteLlmPrices(NOW, { fetch: fetchMock as unknown as typeof fetch, cachePath }),
      ensureLiteLlmPrices(NOW, { fetch: fetchMock as unknown as typeof fetch, cachePath }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('lookupLiteLlmPrice', () => {
  beforeEach(async () => {
    writeCache(NOW, {
      'future-model': { input: 3, output: 15 },
      'xai/grok-9': { input: 2, output: 10 },
      'b-host/vendor/deep-1': { input: 9, output: 9 },
      'a-host/vendor/deep-1': { input: 1, output: 2 },
    });
    await loadLiteLlmPrices({ cachePath });
  });

  it('matches the exact key first', () => {
    expect(lookupLiteLlmPrice('future-model')).toEqual({ input: 3, output: 15 });
  });

  it('matches a key after its provider prefix', () => {
    expect(lookupLiteLlmPrice('grok-9')).toEqual({ input: 2, output: 10 });
    expect(lookupLiteLlmPrice('vendor/deep-1')).toEqual({ input: 1, output: 2 });
  });

  it('falls back to the first sorted key whose last segment matches', () => {
    expect(lookupLiteLlmPrice('deep-1')).toEqual({ input: 1, output: 2 });
  });

  it('returns null for an unknown model', () => {
    expect(lookupLiteLlmPrice('nothing-like-this')).toBeNull();
  });
});
