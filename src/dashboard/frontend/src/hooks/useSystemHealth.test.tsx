import type { SystemHealthSnapshot } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import React from 'react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { DialogProvider } from '../components/DialogProvider';
import { SystemHealthPill } from '../components/SystemHealthPill';
import { usePageStatusPush } from '../lib/pageStatusPush';
import { fetchSystemHealth, useSystemHealth } from './useSystemHealth';

function createWrapper(client: QueryClient) {
  return ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client }, children);
}

function HealthStateProbe() {
  const { data } = useSystemHealth();
  if (!data) return null;
  return <div>{data.state}:{data.agents[0]?.status ?? 'none'}</div>;
}

describe('fetchSystemHealth', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('decodes unknown future statuses to explicit unavailable values', async () => {
    const payload = {
      ...healthFixture(),
      state: 'future-health-state',
      agents: [{
        id: 'agent-future',
        status: 'future-agent-state',
        reasons: [],
      }],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(payload)));

    const snapshot = await fetchSystemHealth();

    expect(snapshot.state).toBe('unavailable');
    expect(snapshot.agents[0]?.status).toBe('unavailable');
  });

  it('lets consumers render unknown future statuses without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      ...healthFixture(),
      state: 'future-health-state',
      agents: [{
        id: 'agent-future',
        status: 'future-agent-state',
        reasons: [],
      }],
    })));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(<HealthStateProbe />, { wrapper: createWrapper(client) });

    expect(await screen.findByText('unavailable:unavailable')).toBeInTheDocument();
    client.clear();
  });

  it('returns a renderable unavailable snapshot when decoding fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ status: 'unavailable' }, 503)));

    const snapshot = await fetchSystemHealth();

    expect(snapshot).toMatchObject({
      version: 2,
      state: 'unavailable',
      nextPollMs: 15_000,
      host: {
        state: 'unavailable',
        platform: 'unsupported',
        metrics: {
          cpuPercent: null,
          availableMemoryBytes: null,
        },
      },
      admission: {
        state: 'unavailable',
        availableMemoryBytes: null,
        admittedWorkAgentCount: 0,
      },
      agents: [],
      services: [],
      topConsumers: [],
    });
    expect(snapshot.host.reasons[0]?.message).toContain('503');
  });
});

describe('useSystemHealth polling', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-17T04:00:00.000Z'));
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          gcTime: Infinity,
        },
      },
    });
  });

  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('polls measuring state every second, then honors nextPollMs', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(healthFixture({
        state: 'measuring',
        host: {
          ...healthFixture().host,
          state: 'measuring',
        },
        nextPollMs: 60_000,
      })))
      .mockResolvedValueOnce(jsonResponse(healthFixture({ nextPollMs: 4_000 })))
      .mockResolvedValue(jsonResponse(healthFixture({ nextPollMs: 4_000 })));
    vi.stubGlobal('fetch', fetchMock);

    const { result, unmount } = renderHook(() => useSystemHealth(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.data?.state).toBe('measuring');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      await vi.runAllTicks();
      await Promise.resolve();
    });
    expect(
      queryClient.getQueryData<SystemHealthSnapshot>(['system-health'])?.state,
    ).toBe('healthy');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_999);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      await vi.runAllTicks();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    unmount();
  });
});

describe('system health that the server announces (PAN-7355)', () => {
  const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    usePageStatusPush.setState({ pushed: new Set(['systemHealth']) });
  });
  afterEach(() => {
    cleanup();
    usePageStatusPush.setState({ pushed: new Set() });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    ['a healthy server', 'healthy', {}, 0],
    ['a critical one', 'critical', {}, 0],
    ['a view that shows the numbers', 'healthy', { live: true }, 4],
    ['an unavailable answer', 'unavailable', {}, 4],
    ['a server that still measures', 'measuring', {}, 60],
  ] as const)('sends for %s (%s, %j) %i reads a minute', async (_case, state, options, reads) => {
    const fetchMock = vi.fn(async () => jsonResponse(healthFixture({ state })));
    vi.stubGlobal('fetch', fetchMock);
    renderHook(() => useSystemHealth(options), { wrapper: createWrapper(client()) });
    await wait(500);
    fetchMock.mockClear();
    await wait(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(reads);
  });

  it('polls as before while the server does not announce it', async () => {
    usePageStatusPush.setState({ pushed: new Set() });
    const fetchMock = vi.fn(async () => jsonResponse(healthFixture()));
    vi.stubGlobal('fetch', fetchMock);
    renderHook(() => useSystemHealth(), { wrapper: createWrapper(client()) });
    await wait(60_500);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('gives the dot the free memory of now when the pointer or the focus comes to it, and polls while it is open', async () => {
    let free = 41;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) !== '/api/system/health') return jsonResponse([]);
      const health = healthFixture();
      const availableMemoryBytes = free * 1024 ** 3;
      return jsonResponse({
        ...health,
        host: { ...health.host, metrics: { ...health.host.metrics, availableMemoryBytes } },
        admission: { ...health.admission, availableMemoryBytes },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const reads = () => { const count = fetchMock.mock.calls.filter(([url]) => String(url) === '/api/system/health').length; fetchMock.mockClear(); return count; };
    render(<DialogProvider><SystemHealthPill /></DialogProvider>, { wrapper: createWrapper(client()) });
    await wait(500);
    const pill = screen.getByTestId('system-health-pill');
    expect(pill.title).toContain('41 GB');
    expect(reads()).toBe(1);

    fireEvent.pointerEnter(pill);
    await wait(100);
    expect(reads()).toBe(0);

    free = 7;
    await wait(60_000);
    expect(reads()).toBe(0);
    fireEvent.pointerEnter(pill);
    fireEvent.focus(pill);
    await wait(100);
    expect(reads()).toBe(1);
    expect(pill.title).toContain('7 GB');

    fireEvent.click(pill);
    await wait(60_000);
    expect(reads()).toBe(4);
    fireEvent.click(pill);
    await wait(60_000);
    expect(reads()).toBe(0);
  });
});

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function healthFixture(
  overrides: Partial<SystemHealthSnapshot> = {},
): SystemHealthSnapshot {
  return {
    version: 2,
    state: 'healthy',
    updatedAt: '2026-07-17T04:00:00.000Z',
    nextPollMs: 15_000,
    host: {
      state: 'healthy',
      platform: 'linux',
      reasons: [],
      metrics: {
        cpuPercent: 12,
        loadAverage1m: 1.2,
        loadPerCore1m: 0.15,
        totalMemoryBytes: 16,
        usedMemoryBytes: 8,
        availableMemoryBytes: 8,
        memoryUsedPercent: 50,
        memoryPressureSomeAvg10: 0,
        memoryPressureFullAvg10: 0,
        memoryPressureFreePercent: null,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        swapUsedPercent: 0,
        swapActivityBytesPerMinute: 0,
        committedMemoryBytes: 8,
        commitLimitBytes: 24,
        virtualCommitmentPercent: 33.3,
      },
    },
    admission: {
      state: 'open',
      availableMemoryBytes: 8,
      admittedWorkAgentCount: 1,
      reasons: [],
    },
    agents: [],
    services: [],
    topConsumers: [],
    summary: {
      cpuPercent: 12,
      loadAverage1m: 1.2,
      loadPerCore1m: 0.15,
      totalMemoryBytes: 16,
      usedMemoryBytes: 8,
      availableMemoryBytes: 8,
      memoryUsedPercent: 50,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      swapUsedPercent: 0,
      committedMemoryBytes: 8,
      commitLimitBytes: 24,
      overcommitPercent: 33.3,
      agentCount: 0,
      workAgentCount: 0,
      planningAgentCount: 0,
      specialistSessionCount: 0,
      leakedSpecialistCount: 0,
      containerCount: 0,
      containerMemoryBytes: 0,
      overdeckMemoryBytes: 0,
      overdeckMemoryPercent: 0,
      smeeRelay: {
        configured: false,
        running: false,
        status: 'unknown',
        message: 'Webhook relay health is unavailable.',
      },
    },
    ...overrides,
  };
}
