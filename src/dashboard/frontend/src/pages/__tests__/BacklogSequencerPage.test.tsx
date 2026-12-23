import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentType, CSSProperties } from 'react';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BacklogSequencerPage } from '../BacklogSequencerPage';
import { useDashboardStore } from '../../lib/store';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

// PAN-6981: the side panel's Actions and pickup-gate blocks need a DialogProvider
// and live queries this page does not set up; covered by their own tests
// (BacklogIssueActions.test.tsx, PickupGateControls.test.tsx), same pattern as
// BacklogDAG.test.tsx.
vi.mock('../../components/backlog/BacklogIssueActions', () => ({ BacklogIssueActions: () => null }));
vi.mock('../../components/backlog/PickupGateControls', () => ({
  PickupGateControls: () => null,
}));

// PAN-6394 FR-31: the DAG view mocks needed to render BacklogDAG without a
// real dagre layout or react-flow canvas (same pattern as BacklogDAG.test.tsx).
vi.mock('reactflow/dist/style.css', () => ({}));
vi.mock('@dagrejs/dagre', () => ({
  default: {
    graphlib: {
      Graph: class {
        setGraph() {}
        setDefaultEdgeLabel() {}
        setNode() {}
        setEdge() {}
        node() { return { x: 100, y: 100 }; }
      },
    },
    layout: () => {},
  },
}));
vi.mock('reactflow', () => ({
  default: ({ nodes, edges, nodeTypes }: { nodes: Array<{ id: string; type?: string; data: unknown }>; edges: Array<{ id: string; style?: CSSProperties }>; nodeTypes: Record<string, ComponentType<{ data: unknown }>> }) => (
    <div data-testid="react-flow">
      {nodes.map((n) => {
        const NodeComponent = nodeTypes[n.type ?? ''];
        return NodeComponent ? <NodeComponent key={n.id} data={n.data} /> : null;
      })}
      {edges.map((edge) => <div key={edge.id} data-testid={`edge-${edge.id}`} />)}
    </div>
  ),
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
  Controls: () => null,
  Handle: () => null,
  MarkerType: { ArrowClosed: 'arrowclosed' },
  Position: { Top: 'top', Bottom: 'bottom' },
  useNodesState: (nodes: unknown[]) => [nodes, vi.fn(), vi.fn()],
  useEdgesState: (edges: unknown[]) => [edges, vi.fn(), vi.fn()],
}));

const node = {
  issueId: 'PAN-3001',
  title: 'Promote this issue',
  rank: 1,
  size: 'S',
  importance: 'high',
  score: 90,
  condition: 'ok',
  dependsOn: [],
  why: 'Highest-value ready work',
  gate: 'auto',
  planning: 'planned',
  inPipeline: false,
  hasPrd: true,
  ready: true,
};

const book = {
  id: 'active-book',
  name: 'Active campaign',
  status: 'running',
  settings: { laneAConcurrency: 2, posture: 'open' },
  items: [],
  createdAt: '2026-07-18T00:00:00.000Z',
  updatedAt: '2026-07-18T00:00:00.000Z',
};

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <BacklogSequencerPage />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  // PAN-6981: the page now persists its sort per project; never leak it between tests.
  localStorage.clear();
});

describe('BacklogSequencerPage order-book promotion', () => {
  it('asks only for Lane A or B, persists to the target book, and links to /orders', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') return Response.json({ nodes: [node], edges: [] });
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders' && !init?.method) return Response.json({ books: [book] });
      if (url === '/api/orders/active-book/items' && init?.method === 'POST') return Response.json({ ...book, items: [{ issue: node.issueId, lane: 'B', order: 1 }] });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    fireEvent.click(await screen.findByRole('button', { name: '+ Order book' }));

    const dialog = screen.getByRole('dialog', { name: `Choose lane for ${node.issueId}` });
    expect(dialog).toHaveTextContent('Add to Active campaign');
    expect(dialog).toHaveTextContent('Lane A');
    expect(dialog).toHaveTextContent('Lane B');
    expect(dialog.querySelectorAll('input, select, textarea')).toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Open Order Book' })).toHaveAttribute('href', '/orders');

    fireEvent.click(screen.getByRole('button', { name: 'Lane B' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/orders/active-book/items', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ item: { issue: node.issueId, lane: 'B' } }),
    })));
    expect(await screen.findByRole('link', { name: 'Open order book' })).toHaveAttribute('href', '/orders');
  });

  it('shows a warning toast and still marks the row as added when the answer carries a warning (add-surfaces.ac3)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') return Response.json({ nodes: [node], edges: [] });
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders' && !init?.method) return Response.json({ books: [book] });
      if (url === '/api/orders/active-book/items' && init?.method === 'POST') {
        return Response.json({
          warnings: [{ code: 'tracker-not-connected', issue: node.issueId, message: `No connected tracker knows ${node.issueId}.` }],
          ...book,
          items: [{ issue: node.issueId, lane: 'B', order: 1 }],
        });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    fireEvent.click(await screen.findByRole('button', { name: '+ Order book' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lane B' }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      `${node.issueId} added to the order book. No connected tracker knows ${node.issueId}.`,
      { duration: 10000 },
    ));
    expect(await screen.findByRole('link', { name: 'Open order book' })).toHaveAttribute('href', '/orders');
  });
});

describe('BacklogSequencerPage Pickup column (PAN-6327)', () => {
  const STATE = { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' as const };

  function stubSequence(nodes: unknown[], books: unknown[] = []) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') return Response.json({ nodes, edges: [] });
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders') return Response.json({ books });
      return Response.json({});
    }));
  }

  async function badgeFor(issueId: string) {
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    const row = await screen.findByText(issueId).then((cell) => cell.closest('tr') as HTMLElement);
    return row.querySelector('[data-testid="backlog-pickup-badge"]');
  }

  afterEach(() => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('has one Pickup column and no Gate or Ready column', async () => {
    const otherNode = { ...node, issueId: 'PAN-3002', ready: false, hasPrd: false };
    stubSequence([{ ...node, state: STATE }, otherNode]);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'List' }));

    expect(await screen.findByRole('columnheader', { name: 'Pickup' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Gate' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Ready' })).toBeNull();
    expect(await screen.findAllByTestId('backlog-pickup-cell')).toHaveLength(2);
    expect(screen.getAllByTestId('backlog-pickup-badge')).toHaveLength(1);
  });

  it('treats an order-book member as released', async () => {
    stubSequence([{ ...node, state: STATE }], [{ ...book, items: [{ issue: node.issueId, lane: 'A', order: 1 }] }]);
    renderPage();
    await waitFor(async () => expect(await badgeFor(node.issueId)).toHaveTextContent('Pickable'));
    expect(await badgeFor(node.issueId)).toHaveAttribute('data-status', 'pickable');
  });

  it('shows a planned issue with a workspace as Needs release, not In flight', async () => {
    stubSequence([{ ...node, inPipeline: true, state: { ...STATE, inPipeline: true } }]);
    renderPage();
    const badge = await badgeFor(node.issueId);
    expect(badge).toHaveTextContent('Needs release');
    expect(badge).toHaveAttribute('data-status', 'needsrelease');
  });

  it('shows In flight when the derived state is working', async () => {
    useDashboardStore.setState({
      derivedIssueStateByIssueId: { [node.issueId]: { issueId: node.issueId, state: 'working' } },
    } as Parameters<typeof useDashboardStore.setState>[0]);
    stubSequence([{ ...node, inPipeline: true, state: { ...STATE, inPipeline: true } }]);
    renderPage();
    const badge = await badgeFor(node.issueId);
    expect(badge).toHaveTextContent('In flight');
  });

  it('counts auto-pickup as released', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') return Response.json({ nodes: [{ ...node, state: STATE }], edges: [], autoPickupBacklog: true });
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders') return Response.json({ books: [] });
      return Response.json({});
    }));
    renderPage();
    expect(await badgeFor(node.issueId)).toHaveTextContent('Pickable');
  });

  it('filters the list by pickup status', async () => {
    stubSequence([
      { ...node, issueId: 'PAN-11', rank: 1, state: STATE },
      { ...node, issueId: 'PAN-12', rank: 2, state: { ...STATE, released: true } },
      { ...node, issueId: 'PAN-13', rank: 3, state: { ...STATE, parked: true } },
    ]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findByText('PAN-13');

    fireEvent.click(screen.getByTestId('backlog-pickup-filter-needsrelease'));
    await waitFor(() => expect(screen.queryByText('PAN-12')).toBeNull());
    expect(screen.getByTestId('backlog-pickup-filter-needsrelease')).toHaveAttribute('aria-pressed', 'true');
    const badges = screen.getAllByTestId('backlog-pickup-badge');
    expect(badges.map((badge) => badge.textContent)).toEqual(['Needs release']);
    expect(screen.getByText('PAN-11')).toBeInTheDocument();
    expect(screen.queryByText('PAN-13')).toBeNull();

    fireEvent.click(screen.getByTestId('backlog-pickup-filter-all'));
    await waitFor(() => expect(screen.getAllByTestId('backlog-pickup-badge')).toHaveLength(3));
  });

  it('shows a count on each status chip', async () => {
    stubSequence([
      { ...node, issueId: 'PAN-21', rank: 1, state: { ...STATE, released: true } },
      { ...node, issueId: 'PAN-22', rank: 2, state: { ...STATE, released: true, gate: 'promote' } },
      { ...node, issueId: 'PAN-23', rank: 3, state: { ...STATE, parked: true } },
    ]);
    renderPage();
    const pickable = await screen.findByTestId('backlog-pickup-filter-pickable');
    expect(pickable).toHaveTextContent('Pickable 2');
    expect(screen.getByTestId('backlog-pickup-filter-parked')).toHaveTextContent('Parked 1');
    expect(screen.getByTestId('backlog-pickup-filter-all')).toHaveTextContent('All 3');
    const vetoed = screen.getByTestId('backlog-pickup-filter-vetoed');
    expect(vetoed).toHaveTextContent('Vetoed 0');
    expect(vetoed).toHaveClass('opacity-60');
    expect(vetoed).toBeEnabled();
    const group = screen.getByRole('group', { name: 'Pickup status' });
    expect(within(group).getAllByRole('button').map((chip) => chip.textContent?.replace(/\s*\d+$/, ''))).toEqual([
      'All', 'In flight', 'Pickable', 'Needs release', 'Needs plan', 'Not ready', 'Parked', 'Vetoed', 'Objection',
    ]);
  });

  it('switches from the forecast to the list filtered to Needs release', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') {
        return Response.json({ nodes: [
          { ...node, issueId: 'PAN-31', rank: 1, state: STATE },
          { ...node, issueId: 'PAN-32', rank: 2, state: { ...STATE, ready: false } },
        ], edges: [] });
      }
      if (url.startsWith('/api/backlog/forecast')) {
        return Response.json({ n: 5, stats: null, inFlight: [], waves: [], lanes: { blocks: [], makespan: 0 }, cohort: [] });
      }
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders') return Response.json({ books: [] });
      return Response.json({});
    }));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Forecast' }));
    expect(await screen.findByText('Nothing is pickable. 1 planned issue waits for your release.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show them' }));

    expect(await screen.findByText('PAN-31')).toBeInTheDocument();
    expect(screen.queryByText('PAN-32')).toBeNull();
    expect(screen.getByTestId('backlog-pickup-filter-needsrelease')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows Epic for a label epic the sequencer did not flag', async () => {
    stubSequence([{ ...node, isEpic: false, state: { ...STATE, released: true, epic: true } }]);
    renderPage();
    const badge = await badgeFor(node.issueId);
    expect(badge).toHaveTextContent('Epic');
    expect(badge).toHaveAttribute('data-status', 'notready');
  });

  it('shows Blocks main as a second badge', async () => {
    stubSequence([{ ...node, state: { ...STATE, blocksMain: true } }]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    expect(await screen.findByTestId('backlog-blocks-main-badge')).toHaveTextContent('Blocks main');
  });
});

describe('BacklogSequencerPage planned marker (PAN-5928)', () => {
  it("tooltips the spec-exists marker 'Has spec — planned', never 'ready for work'", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') return Response.json({ nodes: [node], edges: [] });
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders') return Response.json({ books: [] });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'List' }));

    expect(await screen.findByTitle('Has spec — planned')).toBeInTheDocument();
    expect(screen.queryByTitle('Has spec — ready for work')).toBeNull();
  });
});

describe('BacklogSequencerPage sortable headers', () => {
  const rank1 = { ...node, issueId: 'PAN-1', rank: 1, score: 10, state: undefined };
  const rank2 = { ...node, issueId: 'PAN-2', rank: 2, score: 30, state: { ready: true, planned: false, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' } };
  const rank3 = { ...node, issueId: 'PAN-3', rank: 3, score: 20, state: { ready: false, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' } };

  function stubFetch() {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') return Response.json({ nodes: [rank1, rank2, rank3], edges: [] });
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url.startsWith('/api/orders')) return Response.json({ books: [] });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function issueOrder() {
    return screen.getAllByText(/^PAN-\d$/).map((el) => el.textContent?.match(/PAN-\d+/)?.[0]);
  }

  it('renders default rank order, then reorders on Pickup clicks with aria-sort flipping', async () => {
    stubFetch();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByTestId('backlog-pickup-cell');

    expect(issueOrder()).toEqual(['PAN-1', 'PAN-2', 'PAN-3']);

    const readySort = screen.getByTestId('backlog-sort-ready');
    fireEvent.click(readySort);
    await waitFor(() => expect(issueOrder()).toEqual(['PAN-2', 'PAN-3', 'PAN-1']));
    expect(screen.getByRole('columnheader', { name: 'Pickup' })).toHaveAttribute('aria-sort', 'ascending');

    fireEvent.click(readySort);
    await waitFor(() => expect(issueOrder()).toEqual(['PAN-1', 'PAN-3', 'PAN-2']));
    expect(screen.getByRole('columnheader', { name: 'Pickup' })).toHaveAttribute('aria-sort', 'descending');
  });

  it('sorts by descending score when the Score header is clicked', async () => {
    stubFetch();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByTestId('backlog-pickup-cell');

    fireEvent.click(screen.getByTestId('backlog-sort-score'));
    await waitFor(() => expect(issueOrder()).toEqual(['PAN-2', 'PAN-3', 'PAN-1']));
  });
});

describe('BacklogSequencerPage DAG view ignores dismissed edges (PAN-6394 FR-31)', () => {
  function dagNode(issueId: string, rank: number, over: Record<string, unknown> = {}) {
    return { ...node, issueId, rank, state: undefined, ...over };
  }

  function stubSequence(nodes: unknown[], edges: unknown[]) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') return Response.json({ nodes, edges });
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders') return Response.json({ books: [] });
      return Response.json({});
    }));
  }

  it('renders only the live edge, not the dismissed one, when under the graph budget (frontend-edge-cleanup.ac1)', async () => {
    stubSequence(
      [dagNode('PAN-1', 1), dagNode('PAN-2', 2), dagNode('PAN-3', 3)],
      [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks' },
        { from: 'PAN-1', to: 'PAN-3', type: 'unblocks', dismissed: true },
      ],
    );
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'DAG' }));
    await screen.findByTestId('react-flow');

    expect(screen.getByTestId('edge-e-0-PAN-1-PAN-2')).toBeInTheDocument();
    expect(screen.queryByTestId('edge-e-1-PAN-1-PAN-3')).toBeNull();
  });

  it('does not add an issue linked to the top set only by a dismissed edge; it stays in the hidden count (frontend-edge-cleanup.ac2)', async () => {
    // 153 nodes total, so total > DAG_NODE_BUDGET (150) and the neighbor walk
    // runs. PAN-1 (rank 1) is in the top 20 by rank; PAN-200 is reached only
    // by a dismissed edge and must stay hidden; PAN-300 is reached by a live
    // edge and must be pulled into the collapsed graph as a neighbor.
    const topNodes = Array.from({ length: 151 }, (_, i) => dagNode(`PAN-${i + 1}`, i + 1));
    stubSequence(
      [...topNodes, dagNode('PAN-200', 200), dagNode('PAN-300', 300)],
      [
        { from: 'PAN-1', to: 'PAN-200', type: 'unblocks', dismissed: true },
        { from: 'PAN-1', to: 'PAN-300', type: 'unblocks' },
      ],
    );
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'DAG' }));
    await screen.findByTestId('react-flow');

    expect(screen.getByText('PAN-300')).toBeInTheDocument();
    expect(screen.queryByText('PAN-200')).toBeNull();
    // 153 total - 21 shown (top 20 by rank + PAN-300, the one live neighbor) = 132 collapsed.
    expect(screen.getByText(/collapsed/)).toHaveTextContent('Showing 21 of 153 issues (top 10% by rank + neighbors); 132 collapsed');
  });
});

describe('unranked issues (PAN-6981)', () => {
  const STATE = { ready: false, planned: false, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' as const };

  const rankedNodes = [
    { ...node, issueId: 'PAN-3001', rank: 1 },
    { ...node, issueId: 'PAN-3002', rank: 2 },
    { ...node, issueId: 'PAN-3003', rank: 3 },
  ];
  const unranked = [
    { issueId: 'PAN-3005', title: 'Fifth unranked issue', isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: STATE },
    { issueId: 'PAN-3004', title: 'Fourth unranked issue', isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: STATE },
  ];

  function stubUnrankedSequence(seqOverrides: Record<string, unknown> = {}) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') {
        return Response.json({ nodes: rankedNodes, edges: [], unranked, project: 'overdeck', ...seqOverrides });
      }
      if (url === '/api/backlog/sequencer-status') return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders') return Response.json({ books: [] });
      return Response.json({});
    }));
  }

  it('renders one row per ranked node plus one per unranked issue, last in default order (ac1)', async () => {
    stubUnrankedSequence();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));

    const rows = await screen.findAllByRole('row');
    const dataRows = rows.filter((row) => row.hasAttribute('data-issue-id'));
    expect(dataRows).toHaveLength(5);
    expect(dataRows.slice(-2).map((row) => row.getAttribute('data-issue-id'))).toEqual(['PAN-3005', 'PAN-3004']);

    const notRankedBadges = screen.getAllByTestId('backlog-not-ranked');
    expect(notRankedBadges).toHaveLength(2);
    for (const badge of notRankedBadges) expect(badge).toHaveTextContent('Not ranked yet');
    expect(screen.getByText('Fifth unranked issue')).toBeInTheDocument();
    expect(screen.getByText('Fourth unranked issue')).toBeInTheDocument();
  });

  it('counts unranked issues in the header and filters the list with the chip (ac2)', async () => {
    stubUnrankedSequence();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');

    expect(screen.getByText(/open issues/)).toHaveTextContent('5 open issues');
    const chip = screen.getByTestId('backlog-unranked-filter');
    expect(chip).toHaveTextContent('Not ranked yet 2');

    fireEvent.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('data-issue-id'));
      expect(rows).toHaveLength(2);
    });
  });

  it('renders unranked rows instead of the empty state when there is no sequence (ac3)', async () => {
    stubUnrankedSequence({ nodes: [] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));

    const rows = await screen.findAllByRole('row');
    expect(rows.filter((row) => row.hasAttribute('data-issue-id'))).toHaveLength(2);
    expect(screen.queryByText('No backlog sequence yet.')).toBeNull();
  });

  it('matches an unranked issue by title in the free-text filter, and excludes it from the DAG (ac4)', async () => {
    stubUnrankedSequence();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');

    fireEvent.change(screen.getByPlaceholderText('filter by id / title…'), { target: { value: 'Fifth unranked' } });
    await waitFor(() => {
      const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('data-issue-id'));
      expect(rows.map((row) => row.getAttribute('data-issue-id'))).toEqual(['PAN-3005']);
    });

    fireEvent.change(screen.getByPlaceholderText('filter by id / title…'), { target: { value: '' } });
    fireEvent.click(await screen.findByRole('button', { name: 'DAG' }));
    await screen.findByTestId('react-flow');
    expect(screen.queryByText('PAN-3005')).toBeNull();
  });

  it('drops an unranked entry from mergeUnrankedNodes whose id is already ranked (ac5)', async () => {
    stubUnrankedSequence({ unranked: [{ ...unranked[0], issueId: 'pan-3001' }, unranked[1]] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));

    const rows = await screen.findAllByRole('row');
    expect(rows.filter((row) => row.hasAttribute('data-issue-id'))).toHaveLength(4);
    expect(screen.getAllByTestId('backlog-not-ranked')).toHaveLength(1);
  });

  it('opens the side panel for an unranked row showing "Not ranked yet" and no Impact score (ac6)', async () => {
    stubUnrankedSequence();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');

    fireEvent.click(screen.getByText('PAN-3005'));

    expect(await screen.findByText('Not ranked yet. The next sequencing pass ranks it.')).toBeInTheDocument();
    expect(screen.queryByText('Impact score')).toBeNull();
  });

  it('keeps the chip visible with a zero count after a refetch empties the unranked list, and a click clears the filter (keep-active-unranked-chip.ac1, keep-active-unranked-chip.ac2)', async () => {
    stubUnrankedSequence();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');

    const chip = screen.getByTestId('backlog-unranked-filter');
    fireEvent.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      expect(screen.getAllByRole('row').filter((row) => row.hasAttribute('data-issue-id'))).toHaveLength(2);
    });

    stubUnrankedSequence({ unranked: [] });
    fireEvent.click(screen.getByTitle('Refresh'));

    await waitFor(() => expect(screen.getByTestId('backlog-unranked-filter')).toHaveTextContent('Not ranked yet 0'));
    expect(screen.getByTestId('backlog-unranked-filter')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryAllByRole('row').filter((row) => row.hasAttribute('data-issue-id'))).toHaveLength(0);

    fireEvent.click(screen.getByTestId('backlog-unranked-filter'));
    await waitFor(() => {
      expect(screen.getAllByRole('row').filter((row) => row.hasAttribute('data-issue-id'))).toHaveLength(3);
    });
    expect(screen.queryByTestId('backlog-unranked-filter')).toBeNull();
  });
});

describe('BacklogSequencerPage Sort control (PAN-6981)', () => {
  const rankedNodes = [
    { ...node, issueId: 'PAN-3001', rank: 1 },
    { ...node, issueId: 'PAN-3002', rank: 2 },
    { ...node, issueId: 'PAN-3003', rank: 3 },
  ];
  const unranked = [
    { issueId: 'PAN-3005', title: 'Fifth unranked issue', isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: undefined },
    { issueId: 'PAN-3004', title: 'Fourth unranked issue', isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: undefined },
  ];

  function stubSortSequence(seqOverrides: Record<string, unknown> = {}) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence' || url.startsWith('/api/backlog/sequence?')) {
        return Response.json({ nodes: rankedNodes, edges: [], unranked, project: 'overdeck', ...seqOverrides });
      }
      if (url === '/api/backlog/sequencer-status' || url.startsWith('/api/backlog/sequencer-status?')) return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders' || url.startsWith('/api/orders?')) return Response.json({ books: [] });
      return Response.json({});
    }));
  }

  function issueIdOrder() {
    return screen.getAllByRole('row')
      .filter((row) => row.hasAttribute('data-issue-id'))
      .map((row) => row.getAttribute('data-issue-id'));
  }

  it('orders rows by issue number descending, unranked included, when "Newest issue first" is chosen (ac1)', async () => {
    stubSortSequence();
    const { unmount } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');

    fireEvent.change(screen.getByTestId('backlog-sort-select'), { target: { value: 'newest' } });
    await waitFor(() => expect(issueIdOrder()).toEqual(['PAN-3005', 'PAN-3004', 'PAN-3003', 'PAN-3002', 'PAN-3001']));

    unmount();
  });

  it('survives a reload: the select stays on "newest" and the first row is still PAN-3005 (ac2)', async () => {
    stubSortSequence();
    const { unmount } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');
    fireEvent.change(screen.getByTestId('backlog-sort-select'), { target: { value: 'newest' } });
    await waitFor(() => expect(issueIdOrder()[0]).toBe('PAN-3005'));
    unmount();

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');
    expect(screen.getByTestId('backlog-sort-select')).toHaveValue('newest');
    expect(issueIdOrder()[0]).toBe('PAN-3005');
  });

  it('shows "Column: Condition ↑" when the Condition header is clicked (ac4)', async () => {
    stubSortSequence();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');

    fireEvent.click(screen.getByTestId('backlog-sort-condition'));

    expect(screen.getByTestId('backlog-sort-select')).toHaveTextContent('Column: Condition ↑');
  });

  it('stores a sort chosen with no ?project= under the response project\'s key, not default, and shows it again at ?project=overdeck (sort-key-resolved-project.ac1)', async () => {
    stubSortSequence();
    const { unmount } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');

    fireEvent.change(screen.getByTestId('backlog-sort-select'), { target: { value: 'newest' } });
    await waitFor(() => expect(issueIdOrder()[0]).toBe('PAN-3005'));

    expect(JSON.parse(localStorage.getItem('overdeck.backlog.sort:overdeck')!)).toEqual({ key: 'issue', direction: 'desc' });
    expect(localStorage.getItem('overdeck.backlog.sort:default')).toBeNull();
    unmount();

    window.history.replaceState(null, '', '/backlog?project=overdeck');
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');
    expect(screen.getByTestId('backlog-sort-select')).toHaveValue('newest');
    window.history.replaceState(null, '', '/');
  });

  it('stores a sort chosen with a response project of null under the default key (sort-key-resolved-project.ac2)', async () => {
    stubSortSequence({ project: null });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    await screen.findAllByRole('row');

    fireEvent.change(screen.getByTestId('backlog-sort-select'), { target: { value: 'newest' } });
    await waitFor(() => expect(issueIdOrder()[0]).toBe('PAN-3005'));

    expect(JSON.parse(localStorage.getItem('overdeck.backlog.sort:default')!)).toEqual({ key: 'issue', direction: 'desc' });
  });

  it('disables the Sort select until the sequence response resolves, then shows the sort stored for the response project (sort-key-resolved-project.ac3)', async () => {
    localStorage.setItem('overdeck.backlog.sort:overdeck', JSON.stringify({ key: 'issue', direction: 'desc' }));
    let resolveSequence!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence' || url.startsWith('/api/backlog/sequence?')) return new Promise<Response>((resolve) => { resolveSequence = resolve; });
      if (url === '/api/backlog/sequencer-status' || url.startsWith('/api/backlog/sequencer-status?')) return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders' || url.startsWith('/api/orders?')) return Response.json({ books: [] });
      return Response.json({});
    }));

    renderPage();
    expect(await screen.findByTestId('backlog-sort-select')).toBeDisabled();

    await act(async () => {
      resolveSequence(Response.json({ nodes: rankedNodes, edges: [], unranked, project: 'overdeck' }));
    });

    await waitFor(() => expect(screen.getByTestId('backlog-sort-select')).not.toBeDisabled());
    expect(screen.getByTestId('backlog-sort-select')).toHaveValue('newest');
  });

  it('enables the Sort select at once with the stored value when the URL names a project, even while the response is pending (sort-key-resolved-project.ac4)', async () => {
    localStorage.setItem('overdeck.backlog.sort:overdeck', JSON.stringify({ key: 'issue', direction: 'desc' }));
    window.history.replaceState(null, '', '/backlog?project=overdeck');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence' || url.startsWith('/api/backlog/sequence?')) return new Promise<Response>(() => {});
      if (url === '/api/backlog/sequencer-status' || url.startsWith('/api/backlog/sequencer-status?')) return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/orders' || url.startsWith('/api/orders?')) return Response.json({ books: [] });
      return Response.json({});
    }));

    renderPage();
    expect(await screen.findByTestId('backlog-sort-select')).not.toBeDisabled();
    expect(screen.getByTestId('backlog-sort-select')).toHaveValue('newest');
    window.history.replaceState(null, '', '/');
  });
});

describe('BacklogSequencerPage project picker (PAN-1999)', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  function stubFetch() {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/backlog/sequence?') || url === '/api/backlog/sequence') {
        return Response.json({ nodes: [node], edges: [], project: url.includes('project=') ? 'mind-your-now' : 'overdeck' });
      }
      if (url.startsWith('/api/backlog/sequencer-status')) return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
      if (url === '/api/registered-projects') {
        return Response.json([{ key: 'overdeck', name: 'Overdeck', path: '/p/od' }, { key: 'mind-your-now', name: 'Mind Your Now', path: '/p/myn' }]);
      }
      if (url.startsWith('/api/orders')) return Response.json({ books: [] });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('requests the ?project= project\'s sequence and sequencer status', async () => {
    window.history.replaceState(null, '', '/backlog?project=mind-your-now');
    const fetchMock = stubFetch();
    renderPage();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/backlog/sequence?project=mind-your-now'));
    expect(fetchMock).toHaveBeenCalledWith('/api/backlog/sequencer-status?project=mind-your-now');
    expect(await screen.findByRole('combobox', { name: 'Project' })).toHaveValue('mind-your-now');
  });

  it('sends the project in a pass request body', async () => {
    window.history.replaceState(null, '', '/backlog?project=mind-your-now');
    const fetchMock = stubFetch();
    renderPage();

    const button = await screen.findByRole('button', { name: /Update changed/ });
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/backlog/sequence/regenerate', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ pass: 'incremental', project: 'mind-your-now' }),
    })));
  });

  it('reads the picked project\'s order books and follows browser back/forward', async () => {
    window.history.replaceState(null, '', '/backlog?project=mind-your-now');
    const fetchMock = stubFetch();
    renderPage();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/orders?project=mind-your-now'));

    window.history.replaceState(null, '', '/backlog?project=overdeck');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/backlog/sequence?project=overdeck'));
  });

  it('shows the dashboard project from the response when the URL has no key', async () => {
    const fetchMock = stubFetch();
    renderPage();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/backlog/sequence'));
    const picker = await screen.findByRole('combobox', { name: 'Project' });
    await waitFor(() => expect(picker).toHaveValue('overdeck'));
  });
});

describe('BacklogSequencerPage failed sequencer start (PAN-6982)', () => {
  function stubStatus(status: Record<string, unknown>) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/backlog/sequence') return Response.json({ nodes: [node], edges: [] });
      if (url === '/api/backlog/sequencer-status') return Response.json(status);
      return Response.json({});
    }));
  }

  it('says the sequencer failed to start, with its reason, instead of showing a pass running', async () => {
    stubStatus({
      running: false, total: 784, processed: 0, startedAt: null,
      failure: { reason: 'launch abandoned: its harness never took a turn', at: '2026-12-20T04:52:00.000Z' },
    });
    renderPage();

    expect(await screen.findByText('Sequencer failed to start:')).toBeInTheDocument();
    expect(screen.getByText('launch abandoned: its harness never took a turn')).toBeInTheDocument();
    expect(screen.queryByText('Sequencing pass running')).not.toBeInTheDocument();
  });

  it('shows no failure while a pass is running', async () => {
    stubStatus({
      running: true, total: 784, processed: 3, startedAt: new Date().toISOString(),
      failure: { reason: 'launch abandoned', at: '2026-12-20T04:52:00.000Z' },
    });
    renderPage();

    expect(await screen.findByText('Sequencing pass running')).toBeInTheDocument();
    expect(screen.queryByText('Sequencer failed to start:')).not.toBeInTheDocument();
  });
});
