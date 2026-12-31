/** After a change of a book no view shows the old membership (PAN-8038, #5919). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrderBookIssueChip } from '../OrderBookIssueChip';
import type { OrderBookView } from '../types';
import { useOrderBooks } from '../useOrderBooks';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const at = '2026-11-22T12:00:00.000Z';

function book(issues: string[]): OrderBookView {
  return {
    id: 'release', name: 'Release', status: 'ready', phase: 'active', queuePosition: 1, finished: false, project: 'overdeck',
    settings: { laneAConcurrency: 2, posture: 'open' },
    items: issues.map((issue, index) => ({ issue, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator' })),
    createdAt: at, updatedAt: at, progress: { total: issues.length, landed: 0, drained: false, items: [] },
  };
}

let members: string[];
let reads: string[];
let client: QueryClient;
let orders: ReturnType<typeof useOrderBooks>;

function Page() {
  orders = useOrderBooks();
  return <OrderBookIssueChip issueId="PAN-2" />;
}

const OTHER_KEY = ['order-books', 'other'] as const;
const SEQUENCE_KEY = ['backlog-sequence', 'overdeck'] as const;
const FORECAST_KEY = ['backlog-forecast', 3, 'overdeck'] as const;
const PROJECT_KEY = ['order-books', 'overdeck'] as const;

/** A write has answered with these members. */
async function write(next: string[]) {
  members = next;
  await act(async () => { orders.applyBook(book(next)); });
}

beforeEach(async () => {
  members = ['PAN-1'];
  reads = [];
  window.history.replaceState(null, '', '/backlog/orders?project=overdeck');
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(OTHER_KEY, []);
  client.setQueryData(SEQUENCE_KEY, { nodes: [] });
  client.setQueryData(FORECAST_KEY, { waves: [] });
  client.setQueryData(PROJECT_KEY, []);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    reads.push(url);
    if (url === '/api/registered-projects') return Response.json([{ key: 'overdeck', name: 'Overdeck', path: '/o' }, { key: 'other', name: 'Other', path: '/x' }]);
    return Response.json({ books: [book(members)], project: 'overdeck' });
  }));
  render(<QueryClientProvider client={client}><Page /></QueryClientProvider>);
  await waitFor(() => expect(orders.selected?.id).toBe('release'));
  await waitFor(() => expect(client.getQueryData(['order-books'])).toBeDefined());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const stale = (queryKey: readonly unknown[]) => client.getQueryState(queryKey)?.isInvalidated;

describe('a change of a book', () => {
  it('makes a mounted chip appear after an add and go after a remove', async () => {
    expect(screen.queryByRole('link')).toBeNull();
    await write(['PAN-1', 'PAN-2']);
    expect(await screen.findByRole('link', { name: 'A2 in order book Release' })).toBeInTheDocument();
    await write(['PAN-1']);
    await waitFor(() => expect(screen.queryByRole('link')).toBeNull());
  });

  it('marks the sequence, the forecast and the books of the project as old, without reading the sequence', async () => {
    await write(['PAN-1', 'PAN-2']);
    expect([stale(SEQUENCE_KEY), stale(FORECAST_KEY), stale(PROJECT_KEY)]).toEqual([true, true, true]);
    expect(reads.filter((url) => url.startsWith('/api/backlog/'))).toEqual([]);
  });

  it('leaves the books of another project alone', async () => {
    await write(['PAN-1', 'PAN-2']);
    expect(stale(OTHER_KEY)).toBe(false);
    expect(reads.filter((url) => url.includes('project=other'))).toEqual([]);
  });
});
