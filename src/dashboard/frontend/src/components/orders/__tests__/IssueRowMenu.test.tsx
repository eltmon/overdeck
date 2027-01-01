/** The one button that holds the actions of a row where a finger can touch (PAN-8038, #7133). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BookIssueList } from '../BookIssueList';
import type { OrderBookView } from '../types';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const at = '2026-11-22T12:00:00.000Z';

function book(landed = false, issues = ['PAN-1']): OrderBookView {
  return {
    id: 'release', name: 'Release', status: 'draft', phase: 'draft', queuePosition: null, finished: false,
    settings: { laneAConcurrency: 2, posture: 'open' },
    items: issues.map((issue, index) => ({ issue, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator' })),
    createdAt: at, updatedAt: at,
    progress: { total: 1, landed: landed ? 1 : 0, drained: false, items: [{ issue: 'PAN-1', closed: landed, parked: false, terminal: landed }] },
  };
}

function mount(props: { landed?: boolean; readOnly?: boolean; issues?: string[] } = {}) {
  const sent: Array<{ method: string; url: string; body?: unknown }> = [];
  const current = book(props.landed, props.issues);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') sent.push({ method: init.method, url: String(input), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return Response.json(current);
  }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BookIssueList book={current} project="overdeck" readOnly={props.readOnly} flywheelRunning={false} onBookChange={vi.fn()} onError={vi.fn()} />
    </QueryClientProvider>,
  );
  return sent;
}

const more = (issue = 'PAN-1') => screen.getByRole('button', { name: `More: ${issue}` });
function pick(name: string) {
  fireEvent.click(more());
  fireEvent.click(within(screen.getByRole('menu', { name: 'Actions for PAN-1' })).getByRole('menuitem', { name }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the actions of a row in the button More', () => {
  it.each([
    ['Run one at a time', `Run one at a time: PAN-1`],
    ['Remove', 'Remove: PAN-1'],
  ])('%s sends the request of the hover action', async (name, hoverName) => {
    const sent = mount();
    fireEvent.click(screen.getByRole('button', { name: hoverName }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    pick(name);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual(sent[0]);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('Options shows the options of the row', () => {
    mount();
    pick('Options');
    expect(screen.getByLabelText('Options for PAN-1')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('moves a row up and down, and leaves out the way that it cannot go (PAN-8431)', async () => {
    const sent = mount({ issues: ['PAN-1', 'PAN-2', 'PAN-3'] });
    const itemsOf = (issue: string) => {
      fireEvent.click(more(issue));
      const names = within(screen.getByRole('menu')).getAllByRole('menuitem').map((entry) => entry.textContent);
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      return names.filter((name) => name?.startsWith('Move'));
    };
    expect(['PAN-1', 'PAN-2', 'PAN-3'].map(itemsOf)).toEqual([['Move down'], ['Move up', 'Move down'], ['Move up']]);
    pick('Move down');
    await vi.waitFor(() => expect(sent).toEqual([{ method: 'PATCH', url: '/api/orders/release/items/PAN-1?project=overdeck', body: { lane: 'A', order: 2 } }]));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each([['a landed row', { landed: true }], ['the read-only list', { readOnly: true }]])('%s has no button More', (_name, props) => {
    mount(props);
    expect(screen.queryByRole('button', { name: 'More: PAN-1' })).toBeNull();
  });
});
