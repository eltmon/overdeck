import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { useRollingSpend, ROLLING_SPEND_REFETCH_MS } from '../useRollingSpend';
import { useDashboardStore } from '../../lib/store';
import type { DomainEvent } from '@overdeck/contracts';

const fetchMock = vi.fn();

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = renderHook(() => useRollingSpend(), { wrapper: wrapper(client) });
  return { view, client };
}

function jsonResponse(body: unknown, init: { status?: number } = {}) {
  return {
    ok: (init.status ?? 200) < 400,
    status: init.status ?? 200,
    json: async () => body,
  };
}

function costEventRecorded(sequence: number): DomainEvent {
  return {
    type: 'cost.event_recorded',
    sequence,
    timestamp: new Date().toISOString(),
    payload: {
      agentId: 'agent-pan-1',
      issueId: 'PAN-1',
      cost: 0.1,
      inputTokens: 1,
      outputTokens: 1,
    },
  } as unknown as DomainEvent;
}

function planningSync(sequence: number): DomainEvent {
  return {
    type: 'planning.sync',
    sequence,
    timestamp: new Date().toISOString(),
    payload: { issueId: 'PAN-1', status: 'running' },
  } as unknown as DomainEvent;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useRollingSpend', () => {
  it('returns the server total on first fetch', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ totalCost: 234.91, entryCount: 2608, window: 'day' }),
    );

    const { view } = setup();
    await waitFor(() => expect(view.result.current.totalCost).toBe(234.91));
  });

  it('returns undefined when the response has no totalCost', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    const { view } = setup();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(view.result.current.totalCost).toBeUndefined();
  });

  it('refetches once per throttle window after cost events', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse({ totalCost: 1, window: 'day' }));

    const { view } = setup();
    await vi.waitFor(() => expect(view.result.current.totalCost).toBe(1));
    const callsAfterFirstFetch = fetchMock.mock.calls.length;

    useDashboardStore.getState().applyEvents([costEventRecorded(1)]);
    useDashboardStore.getState().applyEvents([costEventRecorded(2)]);
    useDashboardStore.getState().applyEvents([costEventRecorded(3)]);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirstFetch);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirstFetch + 1);
  });

  it('returns undefined when a refetch fails after a success', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(jsonResponse({ totalCost: 10, window: 'day' }));

    const { view } = setup();
    await vi.waitFor(() => expect(view.result.current.totalCost).toBe(10));

    fetchMock.mockResolvedValueOnce(jsonResponse({ totalCost: 'x', window: 'day' }));
    useDashboardStore.getState().applyEvents([costEventRecorded(4)]);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(view.result.current.totalCost).toBeUndefined());

    fetchMock.mockResolvedValueOnce(jsonResponse({ totalCost: 10, window: 'day' }));
    await vi.advanceTimersByTimeAsync(ROLLING_SPEND_REFETCH_MS);
    await vi.waitFor(() => expect(view.result.current.totalCost).toBe(10));

    fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 500 }));
    useDashboardStore.getState().applyEvents([costEventRecorded(5)]);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(view.result.current.totalCost).toBeUndefined());
  });

  it('ignores other domain events', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse({ totalCost: 1, window: 'day' }));

    const { view } = setup();
    await vi.waitFor(() => expect(view.result.current.totalCost).toBe(1));
    const callsAfterFirstFetch = fetchMock.mock.calls.length;

    useDashboardStore.getState().applyEvents([planningSync(6)]);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(fetchMock.mock.calls.length).toBe(callsAfterFirstFetch);
  });
});
