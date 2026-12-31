/** The three parts of Backlog and their addresses (PAN-8038). */
import { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeCurrentRoute } from '../../App/routes';
import { openBacklogFromMenu } from '../../components/backlog/backlogMapAddress';
import { DialogProvider } from '../../components/DialogProvider';
import { useDashboardStore } from '../../lib/store';
import { BacklogSequencerPage } from '../BacklogSequencerPage';
import { OrderBookPage } from '../OrderBookPage';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const BOOK = {
  id: 'release', name: 'Release book', status: 'ready', phase: 'active', queuePosition: 1, finished: false,
  settings: { laneAConcurrency: 2, posture: 'open' }, items: [], createdAt: '2026-11-22T12:00:00.000Z',
  updatedAt: '2026-11-22T12:00:00.000Z', progress: { total: 0, landed: 0, drained: false, items: [] },
  validation: { blocks: [], warns: [] }, project: 'demo', projectName: 'Demo',
};

let reads: string[];

/** What the app does with the two tabs: it follows the path, after the old address is rewritten. */
function Parts() {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const follow = () => {
      normalizeCurrentRoute();
      setPath(window.location.pathname);
    };
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);
  return path === '/backlog/orders' ? <OrderBookPage /> : <BacklogSequencerPage />;
}

function mount(address: string) {
  window.history.replaceState({}, '', address);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider><Parts /></DialogProvider>
    </QueryClientProvider>,
  );
}

const parts = () => within(screen.getByRole('group', { name: 'View' }));
const press = (name: string) => fireEvent.click(parts().getByRole('button', { name }));
const pressed = () => parts().getAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.textContent);
const address = () => `${window.location.pathname}${window.location.search}`;
/** Back of the browser; happy-dom does not fire `popstate` for `history.back()`. */
function back(to: string) {
  window.history.replaceState({}, '', to);
  act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
}
const bookHeading = () => screen.findByRole('heading', { name: 'Release book' });

beforeEach(() => {
  reads = [];
  useDashboardStore.setState({ issuesRaw: [], bootstrapComplete: true, drawer: { issueId: null, tab: 'overview' }, derivedIssueStateByIssueId: {} });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    reads.push(url);
    if (url.startsWith('/api/backlog/sequencer-status')) return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
    if (url.startsWith('/api/backlog/sequence')) return Response.json({ nodes: [], edges: [], zones: [], unranked: [], autoPickupBacklog: false, project: 'demo', slots: null });
    if (url.startsWith('/api/backlog/forecast')) return Response.json({ n: 1, inFlight: [], waves: [], lanes: { makespan: 0, blocks: [] } });
    if (url === '/api/registered-projects') return Response.json([{ key: 'demo', name: 'Demo', path: '/demo', issuePrefixes: ['A'] }, { key: 'acme', name: 'Acme', path: '/acme', issuePrefixes: ['AC'] }]);
    if (url.startsWith('/api/orders?all=1')) return Response.json({ books: [BOOK], reading: 0, failed: [] });
    if (url.startsWith('/api/orders')) {
      // `demo` is the server's own project.
      const project = new URL(url, 'http://dashboard').searchParams.get('project') ?? 'demo';
      return Response.json({ books: [{ ...BOOK, project }], project });
    }
    if (url.startsWith('/api/flywheel/status')) return Response.json({ run: 'idle' });
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

describe('the parts of Backlog (PAN-8038)', () => {
  it('opens Order books of the same project, under the same head', async () => {
    mount('/backlog?project=demo');
    expect(pressed()).toEqual(['What starts next']);
    press('Order books');
    expect(address()).toBe('/backlog/orders?project=demo');
    expect(await bookHeading()).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Backlog');
    expect(parts().getAllByRole('button').map((button) => button.textContent)).toEqual(['What starts next', 'Forecast', 'Order books']);
    expect(pressed()).toEqual(['Order books']);
  });

  it('sends no request for the forecast or the sequencer from Order books', async () => {
    mount('/backlog/orders?project=demo&book=release');
    await bookHeading();
    expect(reads.filter((url) => url.includes('/api/backlog/forecast') || url.includes('sequencer-status'))).toEqual([]);
  });

  it.each([
    ['/backlog/orders?project=demo&book=release', 'Forecast', '/backlog?project=demo&view=forecast'],
    ['/backlog/orders?all=1&project=demo&book=release', 'What starts next', '/backlog?project=demo'],
    ['/backlog/orders?all=1', 'Forecast', '/backlog?view=forecast'],
    ['/backlog?project=demo&map=A-1', 'Order books', '/backlog/orders?project=demo'],
  ])('from %s, %s carries only the project', async (from, part, to) => {
    mount(from);
    // From All projects the project is the one of the open book, so the book comes first.
    if (from.includes('book=')) await bookHeading();
    press(part);
    expect(address()).toBe(to);
  });

  it('goes from the Forecast back to the book with Back', async () => {
    mount('/backlog/orders?project=demo&book=release');
    await bookHeading();
    const entries = window.history.length;
    press('Forecast');
    expect(window.history.length).toBe(entries + 1);
    expect(pressed()).toEqual(['Forecast']);
    back('/backlog/orders?project=demo&book=release');
    expect(await bookHeading()).toBeInTheDocument();
    expect(pressed()).toEqual(['Order books']);
    expect(address()).toBe('/backlog/orders?project=demo&book=release');
  });

  it('opens the Forecast from its address', () => {
    mount('/backlog?view=forecast');
    expect(pressed()).toEqual(['Forecast']);
  });

  it('does nothing on a press of the open part', async () => {
    mount('/backlog/orders?project=demo&book=release');
    await bookHeading();
    const entries = window.history.length;
    press('Order books');
    expect(window.history.length).toBe(entries);
    expect(address()).toBe('/backlog/orders?project=demo&book=release');
  });

  it.each([
    ['/backlog/orders?project=acme&book=release', '/backlog?project=acme'],
    // All projects names no project in the address; the head has the one of the open book.
    ['/backlog/orders?all=1', '/backlog?project=demo'],
  ])('from %s, the menu entry keeps the project of the open book', async (from, to) => {
    mount(from);
    await bookHeading();
    act(() => { expect(openBacklogFromMenu()).toBe(true); });
    expect(address()).toBe(to);
    expect(pressed()).toEqual(['What starts next']);
  });

  it.each([
    ['/backlog?project=demo', 'Order books'],
    ['/backlog?project=demo', 'Forecast'],
    ['/backlog/orders?project=demo&book=release', 'Forecast'],
    ['/backlog/orders?project=demo&book=release', 'What starts next'],
  ])('from %s, a press on %s puts the focus on the button of that part', async (from, part) => {
    mount(from);
    if (from.includes('book=')) await bookHeading();
    press(part);
    await waitFor(() => expect(parts().getByRole('button', { name: part })).toHaveFocus());
  });

  it('takes no focus on a load or with Back', async () => {
    mount('/backlog/orders?project=demo&book=release');
    await bookHeading();
    expect(document.body).toHaveFocus();
    press('Forecast');
    (document.activeElement as HTMLElement).blur();
    back('/backlog/orders?project=demo&book=release');
    await bookHeading();
    expect(document.body).toHaveFocus();
  });
});
