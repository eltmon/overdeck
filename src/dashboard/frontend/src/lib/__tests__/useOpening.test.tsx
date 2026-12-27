/** PAN-7600: only what a person opens is marked; what an open page refreshes by itself is not. */
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OPENING_MS, useOpening } from '../useOpening';

const MINUTE = 60_000;
const sent: Array<string | undefined> = [];
let client: QueryClient;

function Page({ days }: { days: string }) {
  const opening = useOpening(days);
  useQuery({
    queryKey: ['numbers', days], refetchInterval: MINUTE,
    queryFn: async () => {
      sent.push((opening()?.headers as Record<string, string> | undefined)?.['x-overdeck-opened']);
      return days;
    },
  });
  return null;
}
const page = (days: string) => <QueryClientProvider client={client}><Page days={days} /></QueryClientProvider>;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  sent.length = 0;
  client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } });
});
afterEach(() => { client.clear(); vi.useRealTimers(); });

describe('useOpening', () => {
  it('marks the first request, and none of a page that stays open for an hour', async () => {
    render(page('7'));
    await wait(0);
    expect(sent).toEqual(['1']);
    await wait(60 * MINUTE);
    expect(sent.length).toBeGreaterThan(50);
    expect(sent.slice(1).every((mark) => mark === undefined)).toBe(true);
  });

  it('marks the request of another time window that a person chooses', async () => {
    const { rerender } = render(page('7'));
    await wait(10 * MINUTE);
    sent.length = 0;
    rerender(page('30'));
    await wait(0);
    expect(sent).toEqual(['1']);
    await wait(2 * MINUTE);
    expect(sent.slice(1).every((mark) => mark === undefined)).toBe(true);
  });

  it('does not mark the refresh after an opening that needed no request', async () => {
    const first = render(page('7'));
    await wait(0);
    first.unmount();
    sent.length = 0;
    render(page('7')); // Opened again while the answer is fresh.
    await wait(OPENING_MS);
    expect(sent).toEqual([]);
    await wait(2 * MINUTE);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((mark) => mark === undefined)).toBe(true);
  });
});
