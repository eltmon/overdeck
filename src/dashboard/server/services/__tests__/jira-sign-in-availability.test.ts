/** PAN-6924 D-1: whether overdeck.ai offers the Jira sign-in. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setPageStatusWake } from '../page-status-wake.js';
import { HEALTH_TIMEOUT_MS, JiraSignInAvailabilityCheck, KNOWN_TTL_MS, UNKNOWN_TTL_MS } from '../jira-sign-in-availability.js';

const health = (body: unknown, status = 200) => async () => Response.json(body, { status });

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let check: JiraSignInAvailabilityCheck;
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn<typeof fetch>();
  check = new JiraSignInAvailabilityCheck({ directoryUrl: async () => ({ url: 'https://connect.test' }), fetch: fetchMock, now: Date.now });
});
afterEach(() => { vi.useRealTimers(); });
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('JiraSignInAvailabilityCheck (PAN-6924 D-1)', () => {
  it('answers unknown at once, then what /healthz said', async () => {
    for (const [body, expected] of [[{ ok: true, jira: true }, 'available'], [{ ok: true, jira: false }, 'unavailable'], [{ ok: true }, 'unavailable'], [{ jira: 'true' }, 'unavailable']] as const) {
      const one = new JiraSignInAvailabilityCheck({ directoryUrl: async () => ({ url: 'https://connect.test' }), fetch: fetchMock, now: Date.now });
      fetchMock.mockImplementationOnce(health(body));
      expect(one.current(true)).toBe('unknown');
      await settle();
      expect(one.current(true), JSON.stringify(body)).toBe(expected);
    }
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://connect.test/healthz');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('keeps a known value for ten minutes, and shows it while one refresh runs', async () => {
    fetchMock.mockImplementation(health({ jira: true }));
    check.current(true);
    await settle();
    await vi.advanceTimersByTimeAsync(KNOWN_TTL_MS - 1);
    expect(check.current(true)).toBe('available');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(health({ jira: false }));
    await vi.advanceTimersByTimeAsync(1);
    expect([check.current(true), check.current(true)]).toEqual(['available', 'available']);
    await settle();
    expect(check.current(true)).toBe('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a failed, refused or malformed answer is unknown and is tried again after a minute', async () => {
    for (const answer of [async () => { throw new Error('offline'); }, health({ jira: true }, 503), async () => new Response('<html>'), health(null)]) {
      const one = new JiraSignInAvailabilityCheck({ directoryUrl: async () => ({ url: 'https://connect.test' }), fetch: fetchMock, now: Date.now });
      fetchMock.mockReset();
      fetchMock.mockImplementation(answer);
      one.current(true);
      await settle();
      expect(one.current(true)).toBe('unknown');
      await vi.advanceTimersByTimeAsync(UNKNOWN_TTL_MS - 1);
      one.current(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      one.current(true);
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  });

  it('gives up on a silent directory after five seconds', async () => {
    let signal: AbortSignal | null | undefined;
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      signal = init?.signal;
      signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    check.current(true);
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(check.current(true)).toBe('unknown');
  });

  it('a signed-out machine sends no request and is unknown, whatever was known before', async () => {
    expect(check.current(false)).toBe('unknown');
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(health({ jira: true }));
    check.current(true);
    await settle();
    expect(check.current(true)).toBe('available');
    expect(check.current(false)).toBe('unknown');
  });

  it('a directory URL that cannot be read is unknown without a request', async () => {
    const one = new JiraSignInAvailabilityCheck({ directoryUrl: async () => ({ error: 'bad' }), fetch: fetchMock, now: Date.now });
    one.current(true);
    await settle();
    expect(one.current(true)).toBe('unknown');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('PAN-8217: a fresh read, a refused sign-in and the wake', () => {
    const wake = vi.fn();
    beforeEach(() => { wake.mockReset(); setPageStatusWake(wake); });
    afterEach(() => { setPageStatusWake(() => undefined); });

    it('reads again inside the minute after no answer, and keeps a known value', async () => {
      fetchMock.mockImplementation(health(null, 503));
      check.current(true);
      await settle();
      expect(check.current(true)).toBe('unknown');
      fetchMock.mockImplementation(health({ jira: true }));
      await expect(check.fresh(true)).resolves.toBe('available');
      await expect(check.fresh(true)).resolves.toBe('available');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(KNOWN_TTL_MS);
      fetchMock.mockImplementation(health({ jira: false }));
      await expect(check.fresh(true)).resolves.toBe('unavailable');
    });

    it('joins a read that is under way', async () => {
      fetchMock.mockImplementation(health({ jira: false }));
      check.current(true);
      await expect(Promise.all([check.fresh(true), check.fresh(true)])).resolves.toEqual(['unavailable', 'unavailable']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('sends nothing while signed out', async () => {
      await expect(check.fresh(false)).resolves.toBe('unknown');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a refused sign-in is unavailable for ten minutes, and an older read does not undo it', async () => {
      let answer: (response: Response) => void = () => {};
      fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
      const reading = check.fresh(true);
      await settle();
      check.noteNotOffered();
      answer(Response.json({ jira: true }));
      await expect(reading).resolves.toBe('unavailable');
      await vi.advanceTimersByTimeAsync(KNOWN_TTL_MS - 1);
      expect(check.current(true)).toBe('unavailable');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('wakes trackerStatus when the value changes, and only then', async () => {
      fetchMock.mockImplementation(health(null, 503));
      await check.fresh(true);
      expect(wake).not.toHaveBeenCalled();
      fetchMock.mockImplementation(health({ jira: true }));
      await check.fresh(true);
      expect(wake.mock.calls).toEqual([['trackerStatus']]);
      await vi.advanceTimersByTimeAsync(KNOWN_TTL_MS);
      await check.fresh(true);
      expect(wake).toHaveBeenCalledTimes(1);
      check.noteNotOffered();
      check.noteNotOffered();
      expect(wake).toHaveBeenCalledTimes(2);
    });
  });
});
