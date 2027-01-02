import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useAutoPresoWebSocket } from '../useAutoPresoWebSocket';
import { DashboardSessionUnauthorizedError } from '../../lib/dashboardSessionError';
import { ensureDashboardSession } from '../../lib/wsTransport';

vi.mock('../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(),
}));

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }
}

describe('useAutoPresoWebSocket — session mint (PAN-1166 W9)', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.mocked(ensureDashboardSession).mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('never opens the whiteboard socket when the mint is refused', async () => {
    vi.mocked(ensureDashboardSession).mockRejectedValue(new Error('refused'));

    const { unmount } = renderHook(() => useAutoPresoWebSocket());

    await waitFor(() => {
      expect(ensureDashboardSession).toHaveBeenCalled();
    });
    expect(MockWebSocket.instances).toHaveLength(0);
    unmount();
  });

  it('opens the whiteboard socket once the mint resolves', async () => {
    vi.mocked(ensureDashboardSession).mockResolvedValue(undefined);

    const { unmount } = renderHook(() => useAutoPresoWebSocket());

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    expect(MockWebSocket.instances[0].url).toMatch(/\/ws\/autopreso$/);
    unmount();
  });
});

describe('useAutoPresoWebSocket: a failed sign-in (PAN-8473)', () => {
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.mocked(ensureDashboardSession).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('opens the socket after a second sign-in works', async () => {
    vi.mocked(ensureDashboardSession)
      .mockRejectedValueOnce(new Error('Dashboard session bootstrap failed: HTTP 503'))
      .mockResolvedValue(undefined);
    const { unmount } = renderHook(() => useAutoPresoWebSocket());

    await pass(999);
    expect(MockWebSocket.instances).toHaveLength(0);
    await pass(1);

    expect(ensureDashboardSession).toHaveBeenCalledTimes(2);
    expect(MockWebSocket.instances).toHaveLength(1);
    unmount();
  });

  it('stops after five more tries', async () => {
    vi.mocked(ensureDashboardSession).mockRejectedValue(new Error('down'));
    const { unmount } = renderHook(() => useAutoPresoWebSocket());

    // The tries come after 1, 2, 4, 8 and 10 s.
    await pass(25_000);
    expect(ensureDashboardSession).toHaveBeenCalledTimes(6);
    await pass(60_000);

    expect(ensureDashboardSession).toHaveBeenCalledTimes(6);
    expect(MockWebSocket.instances).toHaveLength(0);
    unmount();
  });

  it('does not try again after a refusal', async () => {
    vi.mocked(ensureDashboardSession).mockRejectedValue(new DashboardSessionUnauthorizedError('/api/session'));
    const { unmount } = renderHook(() => useAutoPresoWebSocket());

    await pass(60_000);

    expect(ensureDashboardSession).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('does not try again after unmount', async () => {
    vi.mocked(ensureDashboardSession).mockRejectedValue(new Error('down'));
    const { unmount } = renderHook(() => useAutoPresoWebSocket());
    await pass(0);
    unmount();

    await pass(60_000);

    expect(ensureDashboardSession).toHaveBeenCalledTimes(1);
  });
});
