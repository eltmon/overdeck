/**
 * PAN-1862 — desktop notifications for `desktop: true` activity entries.
 * PAN-6264 — none while the machine-wide notification pause is active.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useNotificationPauseStore } from '../../lib/notificationPause';
import { useDashboardStore } from '../../lib/store';
import { useDesktopActivityNotifications } from './useDesktopActivityNotifications';

interface Entry {
  id: string;
  message?: string;
  desktop?: boolean;
}

const notifications: Array<{ title: string; options?: NotificationOptions }> = [];

beforeEach(() => {
  notifications.length = 0;
  useNotificationPauseStore.setState({ status: null });
  useDashboardStore.setState({ recentActivity: [] } as unknown as Partial<ReturnType<typeof useDashboardStore.getState>>);
  class FakeNotification {
    static permission = 'granted';
    onclick: (() => void) | null = null;
    onclose: (() => void) | null = null;
    close = vi.fn();
    constructor(title: string, options?: NotificationOptions) {
      notifications.push({ title, options });
    }
  }
  vi.stubGlobal('Notification', FakeNotification);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function setActivity(entries: Entry[]) {
  useDashboardStore.setState({ recentActivity: entries } as unknown as Partial<ReturnType<typeof useDashboardStore.getState>>);
}

describe('useDesktopActivityNotifications pause gate (PAN-6264)', () => {
  it('creates no Notification for a desktop:true entry that arrives while paused, and still none after resuming with the same entries', () => {
    const { rerender } = renderHook(() => useDesktopActivityNotifications());
    act(() => { useNotificationPauseStore.setState({ status: { paused: true, until: null } }); });

    const entries: Entry[] = [{ id: 'a1', message: 'disk pressure', desktop: true }];
    act(() => { setActivity(entries); });
    rerender();
    expect(notifications).toHaveLength(0);

    act(() => { useNotificationPauseStore.setState({ status: { paused: false, until: null } }); });
    act(() => { setActivity([...entries]); });
    rerender();
    expect(notifications).toHaveLength(0);
  });

  it('creates a Notification for a genuinely new desktop:true entry added after resume', () => {
    const { rerender } = renderHook(() => useDesktopActivityNotifications());
    act(() => { useNotificationPauseStore.setState({ status: { paused: true, until: null } }); });

    const first: Entry[] = [{ id: 'a1', message: 'disk pressure', desktop: true }];
    act(() => { setActivity(first); });
    rerender();
    expect(notifications).toHaveLength(0);

    act(() => { useNotificationPauseStore.setState({ status: { paused: false, until: null } }); });
    act(() => { setActivity([...first, { id: 'a2', message: 'memory pressure', desktop: true }]); });
    rerender();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.options?.tag).toBe('a2');
  });
});

describe('useDesktopActivityNotifications snapshot backlog (PAN-7055)', () => {
  const holding: Entry = { id: 'memory-governor:1', message: 'holding', desktop: false };
  const critical: Entry = { id: 'memory-governor:1', message: 'Memory is critical on this host', desktop: true };

  it('announces a condition already in the backlog when it becomes critical under the same id, once', () => {
    setActivity([holding]);
    const { rerender } = renderHook(() => useDesktopActivityNotifications());
    expect(notifications).toHaveLength(0);

    act(() => { setActivity([critical]); });
    rerender();
    act(() => { setActivity([{ ...critical }]); });
    rerender();
    expect(notifications.map((n) => n.options?.body)).toEqual(['Memory is critical on this host']);
  });

  it('does not replay a critical row that was in the backlog', () => {
    setActivity([critical]);
    const { rerender } = renderHook(() => useDesktopActivityNotifications());
    act(() => { setActivity([{ ...critical }]); });
    rerender();
    expect(notifications).toHaveLength(0);
  });
});
