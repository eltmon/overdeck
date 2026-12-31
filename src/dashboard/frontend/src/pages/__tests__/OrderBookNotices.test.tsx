/** The IDs in the box of problems of a book (PAN-8038). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDrawerHost } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { OrderBookPage } from '../OrderBookPage';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const at = '2026-11-22T12:00:00.000Z';
const BOOK = {
  id: 'release', name: 'Release', status: 'draft', phase: 'draft', queuePosition: null, finished: false,
  settings: { laneAConcurrency: 2, posture: 'open' },
  items: [{ issue: 'PAN-1', lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator' }],
  createdAt: at, updatedAt: at, progress: { total: 1, landed: 0, drained: false, items: [] },
  validation: {
    blocks: [
      { code: 'issue-not-open', issue: 'PAN-1', message: 'This issue is closed.' },
      { code: 'empty-book', issue: 'release', message: 'The book has a problem of its own.' },
    ],
    warns: [],
  },
};

let unregister: () => void;

beforeEach(() => {
  window.history.replaceState(null, '', '/backlog/orders?book=release');
  unregister = registerDrawerHost();
  useDashboardStore.setState({ drawer: { issueId: null, tab: 'overview' }, derivedIssueStateByIssueId: {} });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json([{ key: 'overdeck', name: 'Overdeck', path: '/home/dev/overdeck' }]);
    if (url.startsWith('/api/backlog/sequence')) return Response.json({ nodes: [], edges: [], zones: [], unranked: [], autoPickupBacklog: false, project: 'overdeck', slots: null });
    if (url.startsWith('/api/orders')) return Response.json({ books: [BOOK], project: 'overdeck' });
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  unregister();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('the box of problems', () => {
  const problems = async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <OrderBookPage />
      </QueryClientProvider>,
    );
    await screen.findByText('This issue is closed.', { exact: false });
    return within(document.querySelector<HTMLElement>('[data-notice="problems"]')!);
  };

  it('opens the drawer from the ID of an issue of the book', async () => {
    const link = (await problems()).getByRole('link', { name: 'PAN-1' });
    expect(link).toHaveAttribute('href', '/issues/PAN-1');
    fireEvent.click(link);
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
  });

  it('keeps the ID of a problem of the whole book as text', async () => {
    const box = await problems();
    expect(box.getByText('release')).toBeInTheDocument();
    expect(box.queryByRole('link', { name: 'release' })).toBeNull();
  });
});
