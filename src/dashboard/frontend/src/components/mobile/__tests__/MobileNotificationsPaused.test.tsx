/**
 * PAN-6264 (WI-8) — the phone Needs-you "Notifications paused" banner.
 */
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { useNotificationPauseStore } from '../../../lib/notificationPause';
import { MobileNotificationsPaused } from '../MobileNotificationsPaused';

const START = Date.parse('2026-12-07T10:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  useNotificationPauseStore.setState({ status: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('MobileNotificationsPaused', () => {
  it('renders nothing when not paused', () => {
    useNotificationPauseStore.setState({ status: { paused: false, until: null } });
    render(<MobileNotificationsPaused />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows the until text and a Resume button that posts { paused: false }', async () => {
    const until = new Date(START + 3_600_000).toISOString();
    useNotificationPauseStore.setState({ status: { paused: true, until } });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ paused: false, until: null }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<MobileNotificationsPaused />);
    expect(screen.getByRole('status').textContent).toContain('Notifications paused until');
    const button = screen.getByRole('button', { name: 'Resume' });

    await act(async () => { button.click(); await vi.runAllTimersAsync(); });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ paused: false });

    vi.unstubAllGlobals();
  });

  it('shows "until you turn them back on" for an indefinite pause', () => {
    useNotificationPauseStore.setState({ status: { paused: true, until: null } });
    render(<MobileNotificationsPaused />);
    expect(screen.getByRole('status').textContent).toContain('Notifications paused until you turn them back on');
  });

  it('disappears at the until instant without a reload', async () => {
    const until = new Date(START + 3_600_000).toISOString();
    useNotificationPauseStore.setState({ status: { paused: true, until } });
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));

    render(<MobileNotificationsPaused />);
    expect(screen.getByRole('status')).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(3_600_000); });

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});
