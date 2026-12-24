/**
 * PAN-6445 — health and status polls live in leaf components, so a poll result
 * re-renders only its leaf and never the desktop shell around it.
 */
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShutdownSnapshot } from '@overdeck/contracts';

vi.mock('../components/DegradedModeBanner', () => ({ DegradedModeBanner: () => <span data-testid="mock-degraded" /> }));

const { BackendHealthPoller, DegradedModeHost } = await import('./AppHealthHosts');
const { useConnectionState } = await import('../lib/connectionState');
const { useDashboardStore } = await import('../lib/store');
const { createRenderCounter } = await import('../test-utils/renderCounter');

let healthy = true;
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url === '/api/version' && !healthy) return new Response('down', { status: 503 });
  return new Response(JSON.stringify({ version: '1.0.0' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
});

function withClient(children: ReactNode) {
  const client = new QueryClient();
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('AppHealthHosts (PAN-6445)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    healthy = true;
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    useConnectionState.setState({ serverReachable: true, restarting: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    useDashboardStore.setState({ shutdown: null } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('commits neither the shell holding the poller nor its sibling across healthy polls', async () => {
    const counter = createRenderCounter();
    let shellRenders = 0;
    function Sibling() {
      return <span>shell content</span>;
    }
    function Shell() {
      shellRenders += 1;
      return (
        <>
          <BackendHealthPoller />
          <counter.Probe id="sibling"><Sibling /></counter.Probe>
        </>
      );
    }
    render(withClient(<Shell />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/version').length).toBeGreaterThanOrEqual(3);
    expect(shellRenders).toBe(1);
    expect(counter.count('sibling')).toBe(0);
    expect(useConnectionState.getState().serverReachable).toBe(true);
  });

  it('marks the server unreachable after failed polls and reachable again after one success', async () => {
    render(withClient(<BackendHealthPoller />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(useConnectionState.getState().serverReachable).toBe(true);

    healthy = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(useConnectionState.getState().serverReachable).toBe(false);

    healthy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(useConnectionState.getState().serverReachable).toBe(true);
  });

  it('hides the degraded-mode banner once the shutdown is complete (PAN-5342 D-12)', () => {
    const setShutdown = (phase: ShutdownSnapshot['phase'] | null) => act(() => {
      useDashboardStore.setState({
        shutdown: phase === null ? null : {
          phase, startedAt: '', deadlineAt: '', overdue: false, reboot: false, force: 'never',
          pending: [], writers: [], stoppedCount: 0, warnings: [],
        },
      } as Parameters<typeof useDashboardStore.setState>[0]);
    });
    setShutdown(null);
    render(withClient(<DegradedModeHost />));
    expect(screen.getByTestId('mock-degraded')).toBeInTheDocument();

    setShutdown('draining');
    expect(screen.getByTestId('mock-degraded')).toBeInTheDocument();

    setShutdown('complete');
    expect(screen.queryByTestId('mock-degraded')).toBeNull();
  });
});
