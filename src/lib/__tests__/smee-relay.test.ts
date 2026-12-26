import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRelayFetch, RELAY_RETRY_MAX_MS, relayRetryDelayMs } from '../smee-relay.js';

const SOURCE = 'https://smee.io/abc';
/** The client waits this long itself before each new try. */
const CLIENT_WAIT_MS = 3_000;
const events = () => new Response('', { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** What smee-client's EventSource does: ask, and on any failure or end ask again after its fixed wait. */
async function runFor(ms: number, fetch: (url: string) => Promise<Response>): Promise<void> {
  const end = Date.now() + ms;
  let running = true;
  const loop = (async () => {
    while (running) {
      await fetch(SOURCE).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, CLIENT_WAIT_MS));
    }
  })();
  await vi.advanceTimersByTimeAsync(end - Date.now());
  running = false;
  await vi.advanceTimersByTimeAsync(RELAY_RETRY_MAX_MS + CLIENT_WAIT_MS);
  await loop;
}

describe('the webhook relay without a network', () => {
  it.each([0, 1])('asks under 50 times in an hour (random %d)', async (random) => {
    const inner = vi.fn(async (): Promise<Response> => { throw new TypeError('fetch failed'); });
    await runFor(3_600_000, createRelayFetch({ fetch: inner, random: () => random }));
    expect(inner.mock.calls.length).toBeGreaterThan(20);
    expect(inner.mock.calls.length).toBeLessThan(50);
  });

  it('does not ask in a loop when the host accepts and drops at once, or shows a sign-in page', async () => {
    const drops = vi.fn(async () => events());
    await runFor(3_600_000, createRelayFetch({ fetch: drops, random: () => 0 }));
    expect(drops.mock.calls.length).toBeLessThan(50);

    const portal = vi.fn(async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }));
    const fetch = createRelayFetch({ fetch: portal, random: () => 0 });
    // Rejected, so the client asks again; it would close for good on the answer itself.
    await expect(fetch(SOURCE)).rejects.toThrow('smee.io answered HTTP 200 without an event stream');
  });

  it('reconnects at once after a connection that lasted', async () => {
    const inner = vi.fn(async () => events());
    const fetch = createRelayFetch({ fetch: inner });
    await fetch(SOURCE);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await fetch(SOURCE);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('forwards a webhook without waiting', async () => {
    const inner = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') throw new TypeError('fetch failed');
      return new Response('ok');
    });
    const fetch = createRelayFetch({ fetch: inner });
    await fetch(SOURCE).catch(() => undefined);
    await expect(fetch('http://localhost:3011/api/webhooks/github', { method: 'POST' })).resolves.toBeInstanceOf(Response);
  });

  it('waits at most two minutes', () => {
    expect(relayRetryDelayMs(50, () => 1)).toBe(RELAY_RETRY_MAX_MS);
    expect(relayRetryDelayMs(0)).toBe(0);
  });
});
