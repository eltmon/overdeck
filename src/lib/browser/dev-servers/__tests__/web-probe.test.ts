import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  connectHostFor,
  createWebProbe,
  probeUrl,
  WEB_PROBE_CACHE_TTL_MS,
  WEB_PROBE_TIMEOUT_MS,
  type WebProbeRequest,
} from '../web-probe.js';

/** A request that never answers; it rejects only when aborted. */
const silent: WebProbeRequest = (_url, signal) =>
  new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

describe('createWebProbe', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('marks a server answering 404 as web', async () => {
    const request = vi.fn<WebProbeRequest>(async () => 404);
    const probe = createWebProbe({ request });
    expect(await probe.isWeb('127.0.0.1', 5173)).toBe(true);
    expect(request).toHaveBeenCalledWith('http://127.0.0.1:5173/', expect.any(AbortSignal));
  });

  it('marks a port that does not answer within 1 s as not web', async () => {
    const probe = createWebProbe({ request: silent });
    const result = probe.isWeb('127.0.0.1', 5432);
    await vi.advanceTimersByTimeAsync(WEB_PROBE_TIMEOUT_MS);
    expect(await result).toBe(false);
  });

  it('marks a refused connection as not web', async () => {
    const probe = createWebProbe({ request: async () => Promise.reject(new Error('ECONNREFUSED')) });
    expect(await probe.isWeb('127.0.0.1', 1)).toBe(false);
  });

  it('caches a result for 15 s per host and port', async () => {
    let nowMs = 0;
    const request = vi.fn<WebProbeRequest>(async () => 200);
    const probe = createWebProbe({ request, now: () => nowMs });
    await probe.isWeb('127.0.0.1', 3000);
    nowMs = WEB_PROBE_CACHE_TTL_MS - 1;
    await probe.isWeb('127.0.0.1', 3000);
    expect(request).toHaveBeenCalledTimes(1);
    nowMs = WEB_PROBE_CACHE_TTL_MS;
    await probe.isWeb('127.0.0.1', 3000);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('probe addresses', () => {
  it('connects to wildcard listeners over loopback and brackets IPv6', () => {
    expect(connectHostFor('0.0.0.0')).toBe('127.0.0.1');
    expect(connectHostFor('::')).toBe('::1');
    expect(probeUrl('::', 4000)).toBe('http://[::1]:4000/');
    expect(probeUrl('localhost', 8000)).toBe('http://localhost:8000/');
  });
});
