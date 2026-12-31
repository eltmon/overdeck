import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { issueStateWords } from '../../../lib/issueStateWords';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import type { Issue } from '../../../types';
import { AddIssuesPanel } from '../AddIssuesPanel';
import type { OrderBookView } from '../types';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const at = '2026-11-22T12:00:00.000Z';

function issue(identifier: string, title: string, labels: string[] = [], stateType = 'unstarted'): Issue {
  return { id: identifier, identifier, title, status: 'Open', stateType, priority: 2, labels, url: `https://example.test/${identifier}`, createdAt: at, updatedAt: at } as Issue;
}

function book(id: string, name: string, issues: string[], phase: OrderBookView['phase'] = 'draft'): OrderBookView {
  return {
    id, name, status: phase === 'archived' ? 'complete' : phase === 'draft' ? 'draft' : 'ready', phase, queuePosition: null, finished: false,
    settings: { laneAConcurrency: 2, posture: 'open' },
    items: issues.map((value, index) => ({ issue: value, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator' })),
    createdAt: at, updatedAt: at, progress: { total: issues.length, landed: 0, drained: false },
  };
}

function renderPanel(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

const current = book('current', 'Current', ['PAN-3']);
const other = book('other', 'Other campaign', ['PAN-4'], 'queued');
const archived = book('old', 'Old', ['PAN-5'], 'archived');

function stubFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('backlog-candidates')) {
      return Response.json({ candidates: [
        { issue: 'PAN-7', rank: 23, position: 2, why: 'second in sequence' },
        { issue: 'PAN-6', rank: 14, position: 1, why: 'first in sequence' },
      ] });
    }
    return Response.json(current);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  useDashboardStore.setState({
    issuesRaw: [
      issue('PAN-3', 'Already here', ['frontend']),
      issue('PAN-4', 'Owned elsewhere', ['frontend']),
      issue('PAN-5', 'Archived member', ['frontend']),
      issue('PAN-6', 'First backlog issue'),
      issue('PAN-8', 'Closed frontend work', ['frontend'], 'completed'),
      issue('PAN-9', 'Backend only', ['backend']),
    ],
  } as never);
});
afterEach(() => vi.unstubAllGlobals());

describe('AddIssuesPanel', () => {
  it('links the ID and the title to the issue and says its word, without adding it (PAN-8038)', async () => {
    const unregister = registerDrawerHost();
    useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' } });
    const fetchMock = stubFetch();
    renderPanel(<AddIssuesPanel book={current} books={[current]} />);
    const row = (await screen.findByText('First backlog issue')).closest('[data-candidate]') as HTMLElement;
    const links = within(row).getAllByRole('link');
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([['First backlog issue', '/issues/PAN-6'], ['PAN-6', '/issues/PAN-6']]);
    expect(row).toHaveTextContent(`PAN-6· ${issueStateWords({ derived: { issueId: 'PAN-6', state: 'backlog' }, issue: issue('PAN-6', 'First backlog issue'), standing: null, now: Date.now() }).text}· backlog #1`);
    for (const link of links) fireEvent.click(link);
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-6');
    expect(fetchMock.mock.calls.filter((call) => (call as unknown as [unknown, RequestInit?])[1]?.method === 'POST')).toEqual([]);
    unregister();
  });

  it('asks for the home of an added ticket that has none (PAN-7807)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('backlog-candidates')) return Response.json({ candidates: [{ issue: 'ACME-2', position: 1, why: 'next' }] });
      if (String(input).startsWith('/api/issue-homes')) return Response.json({ shared: {}, homes: {}, tickets: { 'ACME-2': { status: 'missing', sharers: [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }], message: '', suggestion: null } } });
      return Response.json(init?.method === 'POST' ? { ...current, warnings: [{ code: 'home-missing', issue: 'ACME-1', issues: ['ACME-1', 'ACME-2'], message: 'no home' }] } : current);
    }));
    const onBookChange = vi.fn();
    renderPanel(<AddIssuesPanel book={current} books={[current]} onBookChange={onBookChange} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add ACME-2' }));

    const dialog = await screen.findByRole('dialog', { name: 'Choose homes' });
    expect(await within(dialog).findByRole('combobox', { name: 'Home project of ACME-2' })).toBeInTheDocument();
    expect(within(dialog).queryByText('ACME-1')).toBeNull();
    expect(onBookChange).toHaveBeenCalledOnce();
  });

  it('shows backlog candidates by title with their position when the search is empty', async () => {
    stubFetch();
    renderPanel(<AddIssuesPanel book={current} books={[current, other]} />);
    expect(screen.getByText('Top of your backlog')).toBeInTheDocument();
    const first = await screen.findByText('First backlog issue');
    const row = first.closest('[data-candidate]') as HTMLElement;
    expect(row).toHaveAttribute('data-candidate', 'PAN-6');
    expect(within(row).getByText(/backlog #1/)).toBeInTheDocument();
    expect(row).toHaveAttribute('title', 'first in sequence');
    // No title in the store: the sequencer's why text stands in.
    expect(screen.getByText('second in sequence')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Add PAN-/ })).toHaveLength(2);
    expect(screen.getAllByRole('group', { name: 'Add to' })).toHaveLength(1);
  });

  it('does not say that the backlog is empty while the tickets of this project are read (PAN-7690)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ candidates: [] })));
    const reading = (key: string) => useDashboardStore.setState({ ticketsBeingRead: [{ repository: `acme/${key}`, prefix: key.toUpperCase(), projectKeys: [key], read: 300, total: 450 }] });
    try {
      reading('shop');
      renderPanel(<AddIssuesPanel book={current} books={[current]} project="shop" />);
      expect(await screen.findByText('Nothing here yet. 300 of 450 tickets read.')).toBeInTheDocument();
      act(() => reading('other'));
      expect(screen.getByText('The backlog has nothing left to add.')).toBeInTheDocument();
    } finally {
      act(() => useDashboardStore.setState({ ticketsBeingRead: [] }));
    }
  });

  it('says that the issues still load, then asks again and shows them (PAN-7627)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let loading = true;
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(loading
        ? { candidates: [], loading: true }
        : { candidates: [{ issue: 'PAN-6', rank: 14, position: 1, why: 'first in sequence' }] })));
      renderPanel(<AddIssuesPanel book={current} books={[current]} />);
      expect(await screen.findByText('Overdeck is still loading the issues. Try again in a few seconds.')).toBeInTheDocument();
      expect(screen.queryByText('The backlog has nothing left to add.')).toBeNull();
      loading = false;
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(await screen.findByText('First backlog issue')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters open issues by id, title and label', async () => {
    stubFetch();
    renderPanel(<AddIssuesPanel book={current} books={[current, other, archived]} />);
    fireEvent.change(screen.getByLabelText('Search open issues'), { target: { value: 'frontend' } });
    expect(screen.getByText('Open issues')).toBeInTheDocument();
    const ids = [...document.querySelectorAll('[data-candidate]')].map((row) => row.getAttribute('data-candidate'));
    expect(ids).toEqual(['PAN-3', 'PAN-4', 'PAN-5']);
    fireEvent.change(screen.getByLabelText('Search open issues'), { target: { value: 'pan-9' } });
    expect(screen.getByText('Backend only')).toBeInTheDocument();
  });

  it('adds to the lane chosen in Add to', async () => {
    const fetchMock = stubFetch();
    const onBookChange = vi.fn();
    renderPanel(<AddIssuesPanel book={current} books={[current]} project="overdeck" onBookChange={onBookChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'One at a time' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add PAN-6' }));
    await waitFor(() => expect(onBookChange).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/api/orders/current/items?project=overdeck', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ item: { issue: 'PAN-6', lane: 'B' } }),
    }));
  });

  it('marks issues owned by another book and offers no Add button', () => {
    stubFetch();
    renderPanel(<AddIssuesPanel book={current} books={[current, other, archived]} />);
    fireEvent.change(screen.getByLabelText('Search open issues'), { target: { value: 'frontend' } });
    const row = (id: string) => within(document.querySelector(`[data-candidate="${id}"]`) as HTMLElement);
    expect(row('PAN-4').getByText('In Other campaign')).toBeInTheDocument();
    expect(row('PAN-4').queryByRole('button', { name: /Add/ })).toBeNull();
    expect(row('PAN-3').getByText('In this book')).toBeInTheDocument();
    expect(row('PAN-5').getByRole('button', { name: 'Add PAN-5' })).toBeInTheDocument();
  });
});
