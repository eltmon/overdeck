/**
 * PAN-6264 (WI-7) — the Home header's bell / bell-slash split button.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));
vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { useNotificationPauseStore } from '../../../lib/notificationPause';
import { NotificationPauseButton } from '../NotificationPauseButton';

const START = Date.parse('2026-12-07T10:00:00.000Z');

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const originalFetch = global.fetch;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  toastError.mockReset();
  useNotificationPauseStore.setState({ status: null });
});

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  vi.useRealTimers();
});

describe('NotificationPauseButton', () => {
  it('renders "Pause notifications" when not paused, and one click pauses indefinitely', async () => {
    const fetchMock = vi.fn(async () => response({ paused: true, until: null }));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<NotificationPauseButton />);

    const button = screen.getByRole('button', { name: 'Pause notifications' });
    await act(async () => { fireEvent.click(button); await vi.runAllTimersAsync(); });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ paused: true, until: null });
  });

  it('the arrow opens a menu with the three durations in order, and "Pause for 1 hour" sends until = now + 1 h', async () => {
    const fetchMock = vi.fn(async () => response({ paused: true, until: new Date(START + 3_600_000).toISOString() }));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<NotificationPauseButton />);

    fireEvent.click(screen.getByRole('button', { name: 'Choose how long to pause notifications' }));
    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Pause for 1 hour',
      'Pause until tomorrow 8:00',
      'Pause until I turn it back on',
    ]);

    await act(async () => { fireEvent.click(items[0]!); await vi.runAllTimersAsync(); });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      paused: true,
      until: new Date(START + 3_600_000).toISOString(),
    });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('shows "Resume notifications" with "Paused until" text while paused, and reverts at the until instant without a reload', async () => {
    const until = new Date(START + 3_600_000).toISOString();
    useNotificationPauseStore.setState({ status: { paused: true, until } });
    global.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    render(<NotificationPauseButton />);

    const button = screen.getByRole('button', { name: /^Paused.*, resume notifications$/ });
    expect(button.textContent).toMatch(/^Paused until/);

    await act(async () => { await vi.advanceTimersByTimeAsync(3_600_000); });

    expect(screen.getByRole('button', { name: 'Pause notifications' })).toBeInTheDocument();
  });

  it('shows "Paused" for an indefinite pause; clicking it resumes', async () => {
    useNotificationPauseStore.setState({ status: { paused: true, until: null } });
    const fetchMock = vi.fn(async () => response({ paused: false, until: null }));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<NotificationPauseButton />);

    const button = screen.getByRole('button', { name: /^Paused.*, resume notifications$/ });
    expect(button.textContent).toBe('Paused');

    await act(async () => { fireEvent.click(button); await vi.runAllTimersAsync(); });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ paused: false });
  });

  it('a 400 response shows toast.error with the route\'s text', async () => {
    global.fetch = vi.fn(async () => response({ error: 'until must be in the future' }, 400)) as unknown as typeof fetch;
    render(<NotificationPauseButton />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pause notifications' }));
      await vi.runAllTimersAsync();
    });

    expect(toastError).toHaveBeenCalledWith('until must be in the future');
  });
});
