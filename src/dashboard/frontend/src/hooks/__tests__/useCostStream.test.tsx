import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeCostStream, useCostStream, type CostEvent } from '../useCostStream';

function ev(ts: string, cost: number, model = 'claude-opus'): CostEvent {
  return { ts, model, provider: 'anthropic', cost, tokens: 100 };
}

function response(byIssue: Record<string, CostEvent[]>, events?: CostEvent[]) {
  const all = events ?? Object.entries(byIssue).flatMap(([issueId, list]) => list.map((e) => ({ ...e, issueId })));
  return { events: all.slice(0, 50), byIssue, count: all.length };
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  // Let the fetched response parse and the query commit its data.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
}

describe('useCostStream (PAN-6446)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps one cache entry, advances the cursor from byIssue and never flaps the total', async () => {
    // First response: the 50-capped `events` ends at 00:00:01, but byIssue
    // holds a later event, so the cursor must come from byIssue.
    const first = response(
      { 'PAN-1': [ev('2026-12-12T00:00:01.000Z', 1)], 'PAN-2': [ev('2026-12-12T00:00:09.000Z', 2)] },
      [{ ...ev('2026-12-12T00:00:01.000Z', 1), issueId: 'PAN-1' } as CostEvent],
    );
    // Second response repeats only the cursor event (`since` is inclusive).
    const second = response({ 'PAN-2': [ev('2026-12-12T00:00:09.000Z', 2)] }, []);
    // Third response adds a new event.
    const third = response({ 'PAN-2': [ev('2026-12-12T00:00:09.000Z', 2), ev('2026-12-12T00:00:12.000Z', 3)] });
    const bodies = [first, second, third];
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      urls.push(input.toString());
      const body = bodies[Math.min(urls.length - 1, bodies.length - 1)];
      return new Response(JSON.stringify(body), { status: 200 });
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useCostStream({ pollInterval: 5000, limit: 500 }), { wrapper: wrapper(client) });

    await flush();
    expect(urls).toHaveLength(1);
    expect(urls[0]).not.toContain('since=');
    const firstPAN2 = result.current.eventsByIssue['PAN-2'];
    expect(firstPAN2).toHaveLength(1);
    const totalAfterFirst = result.current.totalCost;
    // byIssue carries both records even though the capped `events` list holds one.
    expect(totalAfterFirst).toBe(1 + 2);

    await flush(5000);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain(`since=${encodeURIComponent('2026-12-12T00:00:09.000Z')}`);
    // The repeated cursor event changes nothing.
    expect(result.current.totalCost).toBe(totalAfterFirst);
    expect(result.current.eventsByIssue['PAN-2']).toBe(firstPAN2);

    await flush(5000);
    expect(urls).toHaveLength(3);
    expect(urls[2]).toContain(`since=${encodeURIComponent('2026-12-12T00:00:09.000Z')}`);
    expect(result.current.eventsByIssue['PAN-2']!.map((e) => e.ts)).toEqual([
      '2026-12-12T00:00:09.000Z',
      '2026-12-12T00:00:12.000Z',
    ]);
    expect(result.current.totalCost).toBeGreaterThan(0);
    expect(result.current.totalCost).toBe(1 + 2 + 3);

    const entries = client.getQueryCache().findAll({ queryKey: ['cost-stream'] });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.queryKey).toEqual(['cost-stream', 500]);
  });

  it('keeps every record past the server\'s 50-event cap (52 chronological records)', async () => {
    const all = Array.from({ length: 52 }, (_, i) => ({ ...ev(new Date(Date.UTC(2026, 11, 12, 0, 0, i)).toISOString(), 1), issueId: 'PAN-1' }));
    // Real server shape: `events` is the first 50 of the batch, `byIssue` all 52.
    const first = { events: all.slice(0, 50), byIssue: { 'PAN-1': all.map(({ issueId: _issueId, ...e }) => e) }, count: 52 };
    // Inclusive `since` replays the cursor record.
    const second = { events: [all[51]!], byIssue: { 'PAN-1': [all[51]!].map(({ issueId: _issueId, ...e }) => e) }, count: 1 };
    const bodies = [first, second];
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      const body = bodies[Math.min(calls, bodies.length - 1)];
      calls += 1;
      return new Response(JSON.stringify(body), { status: 200 });
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useCostStream({ pollInterval: 5000, limit: 500 }), { wrapper: wrapper(client) });
    await flush();
    await flush(5000);

    expect(calls).toBe(2);
    expect(result.current.recentEvents).toHaveLength(52);
    expect(result.current.recentEvents.map((e) => e.ts)).toEqual(all.map((e) => e.ts));
    expect(result.current.totalCost).toBe(52);
    expect(result.current.eventsByIssue['PAN-1']).toHaveLength(52);
  });

  it('caps events and every byIssue list at limit, keeping the newest', () => {
    const list = Array.from({ length: 8 }, (_, i) => ev(`2026-12-12T00:00:0${i}.000Z`, i));
    const merged = mergeCostStream(
      { events: [], byIssue: {}, count: 0 },
      response({ 'PAN-1': list, 'PAN-2': list.slice(0, 2) }),
      5,
    );
    expect(merged.events).toHaveLength(5);
    expect(merged.byIssue['PAN-1']!.map((e) => e.cost)).toEqual([3, 4, 5, 6, 7]);
    expect(merged.byIssue['PAN-2']).toHaveLength(2);
    expect(merged.cursor).toBe('2026-12-12T00:00:07.000Z');

    const again = mergeCostStream(merged, response({ 'PAN-1': [ev('2026-12-12T00:00:09.000Z', 9)] }), 5);
    expect(again.byIssue['PAN-1']!.map((e) => e.cost)).toEqual([4, 5, 6, 7, 9]);
    expect(again.events).toHaveLength(5);
    expect(again.cursor).toBe('2026-12-12T00:00:09.000Z');
  });
});
