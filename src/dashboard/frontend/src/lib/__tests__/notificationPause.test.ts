import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NotificationPauseStatus } from '@overdeck/contracts';

vi.mock('../wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const CACHE_KEY = 'overdeck.notificationPause.v1';
const START = Date.parse('2026-12-07T10:00:00.000Z');

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('notification pause (PAN-6264)', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    localStorage.clear();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe('isNotificationsPausedNow', () => {
    it('is false for an unknown status', async () => {
      const { isNotificationsPausedNow, useNotificationPauseStore } = await import('../notificationPause');
      useNotificationPauseStore.setState({ status: null });
      expect(isNotificationsPausedNow()).toBe(false);
    });

    it('is true while until is in the future, then false once it has passed', async () => {
      const { isNotificationsPausedNow, useNotificationPauseStore } = await import('../notificationPause');
      const until = new Date(START + 3_600_000).toISOString();
      useNotificationPauseStore.setState({ status: { paused: true, until } });

      expect(isNotificationsPausedNow()).toBe(true);
      vi.setSystemTime(START + 3_600_000);
      expect(isNotificationsPausedNow()).toBe(false);
    });
  });

  describe('pauseNotifications / resumeNotifications', () => {
    it('pauseNotifications("hour") sends the computed until and updates the store', async () => {
      const { pauseNotifications, useNotificationPauseStore } = await import('../notificationPause');
      const until = new Date(START + 3_600_000).toISOString();
      const fetchMock = vi.fn(async () => response({ paused: true, until }));
      global.fetch = fetchMock as unknown as typeof fetch;

      const error = await pauseNotifications('hour');

      expect(error).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe('/api/notifications/pause');
      expect((init as RequestInit).method).toBe('POST');
      expect(JSON.parse((init as RequestInit).body as string)).toEqual({ paused: true, until });
      expect(useNotificationPauseStore.getState().status).toEqual({ paused: true, until });
    });

    it('a 400 response returns the error text and leaves the store unchanged', async () => {
      const { pauseNotifications, useNotificationPauseStore } = await import('../notificationPause');
      const previous: NotificationPauseStatus = { paused: false, until: null };
      useNotificationPauseStore.setState({ status: previous });
      global.fetch = vi.fn(async () => response({ error: 'until must be in the future' }, 400)) as unknown as typeof fetch;

      const error = await pauseNotifications('hour');

      expect(error).toBe('until must be in the future');
      expect(useNotificationPauseStore.getState().status).toEqual(previous);
    });

    it('a thrown fetch returns "Could not reach the dashboard"', async () => {
      const { resumeNotifications } = await import('../notificationPause');
      global.fetch = vi.fn(async () => { throw new Error('network down'); }) as unknown as typeof fetch;

      expect(await resumeNotifications()).toBe('Could not reach the dashboard');
    });

    it('resumeNotifications posts { paused: false }', async () => {
      const { resumeNotifications } = await import('../notificationPause');
      const fetchMock = vi.fn(async () => response({ paused: false, until: null }));
      global.fetch = fetchMock as unknown as typeof fetch;

      await resumeNotifications();

      const [, init] = fetchMock.mock.calls[0]!;
      expect(JSON.parse((init as RequestInit).body as string)).toEqual({ paused: false });
    });
  });

  describe('useNotificationPauseSync', () => {
    it('fetches on mount and again after 15 s', async () => {
      const { useNotificationPauseSync } = await import('../notificationPause');
      const fetchMock = vi.fn(async () => response({ paused: false, until: null }));
      global.fetch = fetchMock as unknown as typeof fetch;

      renderHook(() => useNotificationPauseSync());
      await act(async () => { await Promise.resolve(); });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('reads on every tick of a hidden tab whose timers run once a minute (PAN-7177)', async () => {
      const { useNotificationPauseSync } = await import('../notificationPause');
      const { setTabHidden } = await import('../../test-utils/tabVisibility');
      const fetchMock = vi.fn(async () => response({ paused: false, until: null }));
      global.fetch = fetchMock as unknown as typeof fetch;
      let tick = () => {};
      const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void) => { tick = run; return 1; }) as unknown as typeof setInterval);

      const { unmount } = renderHook(() => useNotificationPauseSync());
      setTabHidden(true);
      fetchMock.mockClear();
      for (const minute of [1, 2, 3]) {
        vi.setSystemTime(START + minute * 60_000);
        tick();
        expect(fetchMock).toHaveBeenCalledTimes(minute);
      }
      vi.setSystemTime(START + 3 * 60_000 + 15_000);
      tick();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      unmount();
      interval.mockRestore();
      setTabHidden(false);
    });
  });

  describe('useNotificationPauseView', () => {
    it('returns paused before until, then not paused after until, with no store write', async () => {
      const { useNotificationPauseStore, useNotificationPauseView } = await import('../notificationPause');
      const until = new Date(START + 3_600_000).toISOString();
      useNotificationPauseStore.setState({ status: { paused: true, until } });
      // Never resolves: the "not paused" transition below must come from
      // isNotificationsPausedNow's own time evaluation, not a completed refetch.
      global.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;

      const { result } = renderHook(() => useNotificationPauseView());
      expect(result.current).toEqual({ paused: true, until });

      const cachedBefore = localStorage.getItem(CACHE_KEY);
      await act(async () => { await vi.advanceTimersByTimeAsync(3_600_000); });

      expect(result.current.paused).toBe(false);
      expect(result.current.until).toBe(until);
      // No fetch completed, so the store was never written from this pass.
      expect(localStorage.getItem(CACHE_KEY)).toBe(cachedBefore);
    });

    it('re-arms after a MAX_TIMEOUT_MS-clamped timer fires early, instead of expiring then', async () => {
      const { useNotificationPauseStore, useNotificationPauseView } = await import('../notificationPause');
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
      const until = new Date(START + THIRTY_DAYS_MS).toISOString();
      useNotificationPauseStore.setState({ status: { paused: true, until } });
      global.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;

      const { result } = renderHook(() => useNotificationPauseView());
      expect(result.current).toEqual({ paused: true, until });

      // The first scheduled timer is clamped to ~24.8 days; it fires early, well before `until`.
      await act(async () => { await vi.advanceTimersByTimeAsync(2_147_483_647); });
      expect(result.current.paused).toBe(true);

      // It re-armed for the remainder; advancing past `until` now flips it.
      await act(async () => { await vi.advanceTimersByTimeAsync(THIRTY_DAYS_MS); });
      expect(result.current.paused).toBe(false);
    });
  });

  describe('a cached active pause (D-16)', () => {
    it('isNotificationsPausedNow reads true at module load, before any GET resolves', async () => {
      const cached: NotificationPauseStatus = { paused: true, until: new Date(START + 3_600_000).toISOString() };
      localStorage.setItem(CACHE_KEY, JSON.stringify(cached));
      // Never resolves: isNotificationsPausedNow must read the seeded cache, not a fetch result.
      global.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;

      vi.resetModules();
      const { isNotificationsPausedNow } = await import('../notificationPause');

      expect(isNotificationsPausedNow()).toBe(true);
    });

    it('POST helpers send the headers from dashboardMutationJsonHeaders', async () => {
      const { pauseNotifications } = await import('../notificationPause');
      const fetchMock = vi.fn(async () => response({ paused: true, until: null }));
      global.fetch = fetchMock as unknown as typeof fetch;

      await pauseNotifications('indefinite');

      const [, init] = fetchMock.mock.calls[0]!;
      expect((init as RequestInit).headers).toEqual({ 'Content-Type': 'application/json' });
    });
  });
});
