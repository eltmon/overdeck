/**
 * PAN-6264: the machine-wide notification pause, client side.
 *
 * A zustand store, not React Query (D-10): `showPendingInputNotification` is
 * a plain function, and CommandPalette's tests render without a
 * `QueryClientProvider`. `status` is `null` until the first successful GET
 * (or a cached value is seeded at module load, D-16).
 *
 * D-16: a reload during a pause can see agent/conversation data arrive before
 * the first GET answers; an unseeded store would read "not paused" and
 * re-announce every pending item. So `setStatus` also writes `localStorage`
 * key `overdeck.notificationPause.v1`, and the store is seeded from it at
 * module load. `until` is still evaluated at call time, so an expired cached
 * pause reads not paused.
 */
import { useEffect, useState } from 'react';
import { create } from 'zustand';

import { notificationPauseUntil, type NotificationPauseChoice, type NotificationPauseStatus } from '@overdeck/contracts';

import { fetchWithTimeout } from './apiFetch';
import { isPageStatusPushed } from './pageStatusPush';
import { dashboardMutationJsonHeaders } from './wsTransport';

export const NOTIFICATION_PAUSE_POLL_MS = 15_000;
/** PAN-7177: a hidden tab still shows desktop notifications, so it still learns of a pause, but less often. */
export const NOTIFICATION_PAUSE_HIDDEN_POLL_MS = 60_000;

const CACHE_KEY = 'overdeck.notificationPause.v1';

function readCachedStatus(): NotificationPauseStatus | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as unknown;
    if (
      typeof value === 'object' && value !== null &&
      typeof (value as { paused?: unknown }).paused === 'boolean' &&
      (typeof (value as { until?: unknown }).until === 'string' || (value as { until?: unknown }).until === null)
    ) {
      return value as NotificationPauseStatus;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCachedStatus(status: NotificationPauseStatus): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(status));
  } catch {
    // Storage can be full or unavailable (private browsing); the store still holds the value.
  }
}

interface NotificationPauseState {
  /** null until the first successful read, unless D-16 seeded a cached value. */
  status: NotificationPauseStatus | null;
  setStatus: (status: NotificationPauseStatus) => void;
}

export const useNotificationPauseStore = create<NotificationPauseState>((set) => ({
  status: readCachedStatus(),
  setStatus: (status) => {
    writeCachedStatus(status);
    set({ status });
  },
}));

async function postNotificationPause(body: { paused: false } | { paused: true; until: string | null }): Promise<string | null> {
  try {
    const res = await fetchWithTimeout('/api/notifications/pause', {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify(body),
    });
    if (res.ok) {
      useNotificationPauseStore.getState().setStatus(await res.json() as NotificationPauseStatus);
      statusReadAt = Date.now();
      return null;
    }
    const payload = await res.json().catch(() => null) as { error?: string } | null;
    return payload?.error ?? `HTTP ${res.status}`;
  } catch {
    return 'Could not reach the dashboard';
  }
}

/** When the held status was read, or was answered to this page's own change. */
let statusReadAt = 0;

/** PAN-7177: the pause that the server pushed, unless this page read or set it later than `readAt`. */
export function applyWatchedNotificationPause(body: unknown, readAt: number): void {
  if (readAt <= statusReadAt || typeof (body as NotificationPauseStatus | null)?.paused !== 'boolean') return;
  statusReadAt = readAt;
  useNotificationPauseStore.getState().setStatus(body as NotificationPauseStatus);
}

/** GET /api/notifications/pause; on success writes the store. Swallows errors (the store keeps its last value). */
export async function refreshNotificationPause(): Promise<void> {
  try {
    const res = await fetchWithTimeout('/api/notifications/pause');
    if (!res.ok) return;
    useNotificationPauseStore.getState().setStatus(await res.json() as NotificationPauseStatus);
    statusReadAt = Date.now();
  } catch {
    // The store keeps its last (or cached) value.
  }
}

/** POST a pause; resolves with the route's error text, or null on success (store updated from the response). */
export function pauseNotifications(choice: NotificationPauseChoice, now?: Date): Promise<string | null> {
  return postNotificationPause({ paused: true, until: notificationPauseUntil(choice, now ?? new Date()) });
}

/** POST { paused: false }; same result contract. */
export function resumeNotifications(): Promise<string | null> {
  return postNotificationPause({ paused: false });
}

/** Sync check for plain functions (gates): status paused and (until null or until > nowMs). Unknown status = not paused. */
export function isNotificationsPausedNow(nowMs: number = Date.now()): boolean {
  const status = useNotificationPauseStore.getState().status;
  if (!status?.paused) return false;
  return status.until === null || Date.parse(status.until) > nowMs;
}

/** [0, 2_147_483_647]: the largest delay setTimeout accepts without wrapping. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Paused view for components; re-renders at `until` so a timed pause ends on
 * screen without a reload.
 *
 * `paused` is derived from `status` and `expiredFor`, never from a bare
 * `Date.now()`-derived expression in the render body: the React Compiler may
 * treat a zero-argument call like `isNotificationsPausedNow()` as pure and
 * memoize it across renders, which would freeze `paused` at its first value
 * forever. `expiredFor` records which `until` the timer has already fired
 * for; a new pause carries a different `until`, so it reads as paused again
 * without needing to reset `expiredFor` from inside the effect.
 */
export function useNotificationPauseView(): { paused: boolean; until: string | null } {
  const status = useNotificationPauseStore((state) => state.status);
  const until = status?.paused ? status.until : null;
  const [expiredFor, setExpiredFor] = useState<string | null>(null);

  useEffect(() => {
    if (!until) return;
    const untilMs = Date.parse(until);
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      const delay = Math.max(0, Math.min(untilMs - Date.now(), MAX_TIMEOUT_MS));
      timer = setTimeout(() => {
        // A pause longer than MAX_TIMEOUT_MS fires this early: `until` itself hasn't
        // changed, so re-arm for the remainder instead of marking it expired.
        if (Date.now() < untilMs) {
          arm();
          return;
        }
        setExpiredFor(until);
        void refreshNotificationPause();
      }, delay);
    };
    arm();
    return () => clearTimeout(timer);
  }, [until]);

  return { paused: status?.paused === true && (until === null || until !== expiredFor), until };
}

/** "9:00 PM" when `until` is today in local time, else "Tue 8:00 AM". */
export function formatPausedUntil(until: string, now: Date = new Date()): string {
  const target = new Date(until);
  const sameDay = target.getFullYear() === now.getFullYear() && target.getMonth() === now.getMonth() && target.getDate() === now.getDate();
  return target.toLocaleTimeString(undefined, sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

/**
 * Mount once per app shell (D-11): reads now, on window focus and on visibilitychange to visible, and,
 * unless the server pushes the pause (PAN-7177), every 15 s; every 60 s while hidden. Never subscribes
 * to the store.
 */
export function useNotificationPauseSync(): void {
  useEffect(() => {
    void refreshNotificationPause();
    // The clock, not a count of ticks: Chrome runs the timers of a hidden tab only once a minute.
    let lastReadAt = Date.now();
    const interval = setInterval(() => {
      // The server pushes nothing to a hidden tab, whose desktop notifications still obey a pause.
      if (document.visibilityState !== 'hidden' && isPageStatusPushed('notificationPause')) return;
      const elapsed = Date.now() - lastReadAt;
      if (document.visibilityState === 'hidden' && elapsed < NOTIFICATION_PAUSE_HIDDEN_POLL_MS - NOTIFICATION_PAUSE_POLL_MS / 2) return;
      lastReadAt = Date.now();
      void refreshNotificationPause();
    }, NOTIFICATION_PAUSE_POLL_MS);
    const onFocus = () => void refreshNotificationPause();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refreshNotificationPause();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
}
