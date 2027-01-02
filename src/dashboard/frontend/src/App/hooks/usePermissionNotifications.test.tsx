/**
 * PAN-6264 — permission notifications (and the shared
 * `showPendingInputNotification` toast/desktop pair) go silent while the
 * machine-wide notification pause is active. Row-timing coverage lives in
 * usePendingInputDialogs.permission-notify.test.tsx.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastInfo = vi.hoisted(() => vi.fn());
const toastDismiss = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { info: toastInfo, dismiss: toastDismiss } }));
const markAnnounced = vi.hoisted(() => vi.fn());
vi.mock('../../lib/announcer', () => ({ markAnnounced }));

import type { TerminalPendingPermission } from '../../lib/permissionPromptView';
import { useNotificationPauseStore } from '../../lib/notificationPause';
import { showPendingInputNotification, usePermissionNotifications, type PermissionNotificationRow } from './usePermissionNotifications';

const START = new Date('2026-09-27T15:32:21.000Z');

const permission: TerminalPendingPermission = {
  signature: 'Bash command::rm::1:Yes|2:No',
  answerable: true,
  agentLabel: 'Subagent: Research Orca onboarding flow',
  agentKey: 'a9ef',
  toolName: 'Bash',
  header: 'Bash command',
  clipped: false,
  inputPreview: null,
  detailLines: ['rm -f queue/*'],
  reason: null,
  options: [],
  since: START.toISOString(),
};

const pending: PermissionNotificationRow[] = [{ name: '20260927-3978', title: 'Orca study', pendingPermission: permission }];

const notifications: Array<{ title: string; options?: NotificationOptions }> = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  toastInfo.mockReset();
  toastDismiss.mockReset();
  markAnnounced.mockReset();
  notifications.length = 0;
  localStorage.removeItem('overdeck.notificationPause.v1');
  useNotificationPauseStore.setState({ status: null });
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('showPendingInputNotification pause gate', () => {
  it('calls neither toast.info nor new Notification while paused', () => {
    useNotificationPauseStore.setState({ status: { paused: true, until: null } });
    showPendingInputNotification('tag-1', 'Title', 'Body', vi.fn());
    expect(toastInfo).not.toHaveBeenCalled();
    expect(notifications).toHaveLength(0);
  });

  it('calls both when not paused', () => {
    useNotificationPauseStore.setState({ status: { paused: false, until: null } });
    showPendingInputNotification('tag-1', 'Title', 'Body', vi.fn());
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveLength(1);
  });

  it('renders no toast given a cached active pause and a GET that never resolves (D-16)', async () => {
    localStorage.setItem('overdeck.notificationPause.v1', JSON.stringify({ paused: true, until: null }));
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    vi.resetModules();
    const fresh = await import('./usePermissionNotifications');

    fresh.showPendingInputNotification('tag-1', 'Title', 'Body', vi.fn());
    expect(toastInfo).not.toHaveBeenCalled();
    localStorage.removeItem('overdeck.notificationPause.v1');
  });
});

describe('usePermissionNotifications pause gate (PAN-6264)', () => {
  it('shows no toast for a row first seen while paused; after resume a later reminder shows once', async () => {
    useNotificationPauseStore.setState({ status: { paused: true, until: null } });
    renderHook(({ feed }: { feed: PermissionNotificationRow[] }) => usePermissionNotifications(feed, vi.fn()), {
      initialProps: { feed: pending },
    });
    expect(toastInfo).not.toHaveBeenCalled();
    expect(markAnnounced).not.toHaveBeenCalled();

    act(() => { useNotificationPauseStore.setState({ status: { paused: false, until: null } }); });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith('Permission needed', expect.objectContaining({
      description: expect.stringMatching(/^Still waiting · /),
    }));
  });
});

describe('the command in the first notice (PAN-8432)', () => {
  it('stands in the toast only, not in the desktop notification and not in the reminders', async () => {
    const reason = 'This command deletes files.';
    renderHook(() => usePermissionNotifications([{ ...pending[0]!, pendingPermission: { ...permission, reason } }], vi.fn()));

    expect(toastInfo).toHaveBeenCalledWith('Permission needed', expect.objectContaining({
      description: `Orca study · Subagent: Research Orca onboarding flow · Bash: rm -f queue/* · ${reason}`,
    }));
    expect(markAnnounced).toHaveBeenCalledExactlyOnceWith(`20260927-3978::${permission.signature}::${permission.since}`);

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(toastInfo).toHaveBeenCalledTimes(3);
    for (const [, options] of toastInfo.mock.calls.slice(1)) {
      expect(options.description).toBe('Still waiting · Orca study · Subagent: Research Orca onboarding flow · Bash');
    }
    expect(notifications).toHaveLength(3);
    for (const { options } of notifications) expect(options?.body).not.toContain('rm -f');
    expect(markAnnounced).toHaveBeenCalledTimes(1);
  });
});
