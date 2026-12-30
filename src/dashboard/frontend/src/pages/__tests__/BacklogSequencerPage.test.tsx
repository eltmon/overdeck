import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../components/DialogProvider';
import { child, guess, inZones, needs, node, ZONES } from '../../components/backlog/page/__tests__/fixture';
import { LIVE_DERIVED } from '../../components/backlog/page/__tests__/liveShapes';
import type { SequenceResponse } from '../../components/backlog/sequence';
import { issueStateWords } from '../../lib/issueStateWords';
import { useDashboardStore } from '../../lib/store';
import { BacklogSequencerPage } from '../BacklogSequencerPage';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
// Both have their own tests and queries.
vi.mock('../../components/backlog/BacklogIssueActions', () => ({ BacklogIssueActions: () => null }));
vi.mock('../../components/backlog/PickupGateControls', () => ({ PickupGateControls: () => null }));
// happy-dom lays nothing out: give the page and the map a desktop width.
vi.mock('../../components/frame/sidePanelFit', () => ({ useHostWidth: () => ({ hostRef: () => undefined, hostWidth: 1180, panelRef: { current: null } }) }));

// A-1 is being built. A-2 waits for it, A-3 waits for its area, A-4 is first in line, A-5 is not released, A-6 has no plan.
const SEQUENCE: SequenceResponse = {
  nodes: [
    node('A-1', { ...inZones('map'), place: null, frees: ['A-2'] }),
    node('A-2', { place: 1, blockers: ['A-1'], wait: { kind: 'blocked-by', blockers: ['A-1'] } }),
    node('A-3', { place: 2, ...inZones('map'), heldZones: [{ zone: 'map', holder: 'A-1' }], wait: { kind: 'zone-busy', zone: 'map', zoneTitle: 'Area map', holder: 'A-1' } }),
    node('A-4', { place: 3, line: 1 }),
    node('A-5', { place: 4, state: { released: false } }),
    node('A-6', { place: 5, state: { planned: false }, condition: 'stale' }),
    node('A-9', { place: null, isEpic: true }),
  ],
  edges: [needs('A-1', 'A-2'), guess('A-4', 'A-2'), child('A-9', 'A-2'), child('A-9', 'A-1')],
  zones: ZONES,
  unranked: [{ issueId: 'A-50', title: 'Brand new', isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: { ...node('A-50').state!, planned: false } }],
  autoPickupBacklog: false,
  project: 'demo',
  slots: { inUse: 4, free: 0 },
};

let posts: Array<{ url: string; body: Record<string, unknown> }>;
let sequence: SequenceResponse;
let reads: string[];

function mount(onIssueAction = vi.fn(), client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(
    <QueryClientProvider client={client}>
      <DialogProvider><BacklogSequencerPage onIssueAction={onIssueAction} /></DialogProvider>
    </QueryClientProvider>,
  );
  return onIssueAction;
}
const row = (issueId: string) => document.querySelector<HTMLElement>(`[data-testid$="-row"][data-issue-id="${issueId}"]`)!;
const panel = () => screen.getByTestId('backlog-issue-panel');
async function openRow(issueId: string) {
  await waitFor(() => expect(row(issueId)).not.toBeNull());
  fireEvent.click(row(issueId));
  return panel();
}

beforeEach(() => {
  posts = [];
  reads = [];
  sequence = SEQUENCE;
  useDashboardStore.setState({
    issuesRaw: [], agentsById: {}, backendPanesById: {}, bootstrapComplete: true,
    derivedIssueStateByIssueId: { 'A-1': LIVE_DERIVED['A-1'] },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return Response.json({ status: 'ok' });
    }
    reads.push(url);
    if (url.startsWith('/api/backlog/sequencer-status')) return Response.json({ running: false, total: 0, processed: 0, startedAt: null });
    if (url.startsWith('/api/backlog/sequence')) return Response.json(sequence);
    if (url.startsWith('/api/backlog/forecast')) return Response.json({ n: 5, inFlight: [], waves: [], lanes: { blocks: [], makespan: 0 } });
    if (url.startsWith('/api/orders')) return Response.json({ books: [] });
    if (url.startsWith('/api/registered-projects')) return Response.json([{ key: 'demo', name: 'Demo', path: '/demo', issuePrefixes: ['A'] }]);
    if (url.startsWith('/api/session-trees')) return Response.json({ trees: [] });
    if (url.startsWith('/api/issues/resource-allocated')) {
      return Response.json([{ issueId: 'A-1', title: 'Title A-1', branch: 'feature/a-1', status: 'in_progress', stateLabel: 'In Progress', agentStatus: 'running', projectName: 'Demo', projectPath: '/demo' }]);
    }
    return Response.json({});
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
});

describe('Backlog page: the list (PAN-6396)', () => {
  it('says in each row why the issue is not running, in sections', async () => {
    mount();
    await waitFor(() => expect(row('A-2')).not.toBeNull());
    expect(row('A-2')).toHaveTextContent('Planned, not started: waits for A-1 (Building)');
    expect(row('A-3')).toHaveTextContent('Planned, not started: A-1 comes first in Area map (Building)');
    expect(row('A-4')).toHaveTextContent('Planned, not started: first in line');
    expect(row('A-5')).toHaveTextContent('Planned, not started: not released, nobody has told it to start');
    expect(screen.getAllByTestId('backlog-group').map((header) => header.dataset.group)).toEqual(['next', 'waitingIssue', 'waitingArea', 'notReleased', 'needsPlan', 'held']);
    expect(screen.getAllByTestId('backlog-group')[0]).toHaveTextContent('All 4 agent slots are in use');
  });

  it('answers in one look, and each fact shows its rows', async () => {
    mount();
    const facts = await screen.findByTestId('backlog-facts');
    expect(facts).toHaveTextContent('A-4 starts next');
    expect(facts).toHaveTextContent('2 waiting');
    expect(facts).toHaveTextContent('1 for another issue · 1 for a code area');
    fireEvent.click(facts.querySelector('[data-fact="notReleased"]')!);
    expect(screen.getAllByTestId('backlog-row').map((entry) => entry.dataset.issueId)).toEqual(['A-5']);
  });

  it('lists unranked issues, and filters by condition with counts', async () => {
    mount();
    await waitFor(() => expect(row('A-50')).not.toBeNull());
    const filter = screen.getByLabelText('Show');
    expect(within(filter).getByText('Could be closed (1)')).toBeInTheDocument();
    fireEvent.change(filter, { target: { value: 'unranked' } });
    expect(screen.getAllByTestId('backlog-row').map((entry) => entry.dataset.issueId)).toEqual(['A-50']);
  });

  it('offers every order of the old Sort menu, and names a column sort that is not one of them', async () => {
    sequence = { ...SEQUENCE, nodes: SEQUENCE.nodes.map((entry, at) => ({ ...entry, score: at * 10 })) };
    mount();
    await waitFor(() => expect(row('A-5')).not.toBeNull());
    const menu = screen.getByTestId<HTMLSelectElement>('backlog-sort-select');
    expect([...menu.options].map((option) => option.textContent)).toEqual(['Pickup order', 'Longest in this state', 'Open the longest', 'Newest first', 'Oldest issue first', 'Title', 'Size', 'Score']);
    fireEvent.change(menu, { target: { value: 'score' } });
    // A-1 is in flight. The unranked A-50 has no score, so it comes last.
    expect(screen.getAllByTestId('backlog-row').map((entry) => entry.dataset.issueId)).toEqual(['A-9', 'A-6', 'A-5', 'A-4', 'A-3', 'A-2', 'A-50']);
    fireEvent.click(screen.getByTestId('issue-sort-title'));
    expect(menu).toHaveValue('title');
    fireEvent.click(screen.getByTestId('issue-sort-title'));
    expect(menu.selectedOptions[0]).toHaveTextContent('Title, reversed');
  });

  it('sorts newest first and remembers it for the project', async () => {
    mount();
    await waitFor(() => expect(row('A-50')).not.toBeNull());
    fireEvent.change(screen.getByTestId('backlog-sort-select'), { target: { value: 'newest' } });
    expect(screen.getAllByTestId('backlog-row')[0]!.dataset.issueId).toBe('A-50');
    expect(localStorage.getItem('overdeck.backlog.issueSort:demo')).toBe('{"key":"id","desc":true}');
  });

  it('says the backlog could not be read, and never offers a ranking pass for that', async () => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    let broken = true;
    vi.mocked(fetch).mockImplementation(async (input, init) => (broken && String(input).startsWith('/api/backlog/sequence') && !String(input).includes('sequencer') ? new Response('{}', { status: 500 }) : answer(input, init)));
    mount();
    const error = await screen.findByTestId('backlog-error');
    expect(screen.queryByRole('button', { name: 'Rank the backlog' })).toBeNull();
    broken = false;
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(row('A-2')).not.toBeNull());
  });

  it('a fact shows pickup order for this view and keeps the remembered sort', async () => {
    mount();
    await waitFor(() => expect(row('A-50')).not.toBeNull());
    fireEvent.change(screen.getByTestId('backlog-sort-select'), { target: { value: 'newest' } });
    fireEvent.click(screen.getByTestId('backlog-facts').querySelector('[data-fact="waiting"]')!);
    expect(screen.getByTestId('backlog-sort-select')).toHaveValue('pickup');
    expect(localStorage.getItem('overdeck.backlog.issueSort:demo')).toBe('{"key":"id","desc":true}');
  });

  it('offers the first pass when nothing is ranked', async () => {
    sequence = { ...SEQUENCE, nodes: [], edges: [] };
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Rank the backlog' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/backlog/sequence/regenerate', body: { pass: 'creation' } }]));
    expect(screen.queryByTestId('backlog-facts')).toBeNull();
  });
});

describe('Backlog page: what is running, while the server warms up', () => {
  // After a restart `/api/issues/resource-allocated` lacks issues until the first scan of the project ends.
  const withoutFeatures = (answer: () => Response | Promise<Response>) => {
    const other = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => (String(input).startsWith('/api/issues/resource-allocated') ? answer() : other(input, init)));
  };
  const lanes = () => screen.queryAllByTestId('pipeline-row').map((entry) => entry.dataset.issueId);
  const setStore = (derived: unknown, bootstrapComplete: boolean) => useDashboardStore.setState({ derivedIssueStateByIssueId: derived, bootstrapComplete } as unknown as Parameters<typeof useDashboardStore.setState>[0]);

  it.each([['stuck', 'the agent got stuck'], ['api-error', 'the agent cannot go on']])('a running issue says after its word that %s (PAN-8028)', async (attention, reason) => {
    setStore({ ...LIVE_DERIVED, 'A-1': { ...LIVE_DERIVED['A-1'], attention } }, true);
    mount();
    await waitFor(() => expect(lanes()).toContain('A-1'));
    const row = screen.getAllByTestId('pipeline-row').find((entry) => entry.dataset.issueId === 'A-1')!;
    expect(row.querySelector('[data-cell="status"]')).toHaveTextContent(`Building: ${reason}`);
  });

  it.each([
    ['answers an empty list', () => Response.json([])],
    ['fails', () => new Response('{}', { status: 503 })],
    ['has not answered', () => new Promise<Response>(() => {})],
  ])('shows every running issue from the live states when the feature list %s', async (_case, answer) => {
    withoutFeatures(answer);
    setStore(LIVE_DERIVED, true);
    mount();
    const facts = await screen.findByTestId('backlog-facts');
    await waitFor(() => expect(lanes()).toEqual(['A-1', 'A-2', 'A-3', 'A-4']));
    expect(facts).toHaveTextContent('4 in progress');
    expect(facts).toHaveTextContent('1 building · 2 in review · 1 to merge');
    // Each open issue shows once: in a lane or in the backlog.
    const backlog = screen.getAllByTestId('backlog-row').map((entry) => entry.dataset.issueId);
    expect(backlog.filter((id) => lanes().includes(id))).toEqual([]);
  });

  it('says that it is still reading before either source answers, not that nothing runs', async () => {
    withoutFeatures(() => Response.json([]));
    setStore({}, false);
    mount();
    expect(await screen.findByTestId('backlog-facts')).toHaveTextContent('Reading what is running');
    expect(screen.getByTestId('running-unknown')).toHaveTextContent('Reading what is running…');
    expect(screen.getByTestId('backlog-facts')).not.toHaveTextContent('No issue is in flight');
    act(() => setStore({}, true));
    expect(screen.getByTestId('backlog-facts')).toHaveTextContent('No issue is in flight');
  });

  const scanned = (state: string, issues: unknown[] = []) => () => Response.json({ issues, scan: { complete: false, projects: { demo: { state } } } });

  it('says that it is still reading while the server has not scanned the project, although the states are loaded (PAN-7251)', async () => {
    withoutFeatures(scanned('waiting'));
    setStore({}, true);
    mount();
    expect(await screen.findByTestId('running-unknown')).toHaveTextContent('Reading what is running…');
    expect(screen.getByTestId('backlog-facts')).toHaveTextContent('Reading what is running');
    expect(screen.getByTestId('backlog-facts')).not.toHaveTextContent('No issue is in flight');
  });

  it('says that what is running is not known when the scan failed (PAN-7251)', async () => {
    withoutFeatures(scanned('failed'));
    setStore({}, true);
    mount();
    await waitFor(() => expect(screen.getByTestId('backlog-facts')).toHaveTextContent('What is running is not known'));
    expect(screen.getByTestId('pipeline-empty')).toHaveTextContent('could not be read');
  });

  it('counts what is known so far while the project is not scanned (PAN-7251)', async () => {
    withoutFeatures(scanned('waiting'));
    setStore(LIVE_DERIVED, true);
    mount();
    await waitFor(() => expect(screen.getByTestId('backlog-facts')).toHaveTextContent('1 building · 2 in review · 1 to merge so far'));
  });
});

describe('Backlog page: the issue panel', () => {
  it('explains the wait and draws the map of the neighbourhood only', async () => {
    mount();
    const aside = await openRow('A-2');
    expect(within(aside).getByTestId('backlog-why')).toHaveTextContent('A-1 (Building) must land first.');
    expect(within(aside).getAllByTestId('map-box').map((box) => box.dataset.issueId).sort()).toEqual(['A-1', 'A-2', 'A-4']);
    expect(aside.querySelectorAll('[data-edge]')).toHaveLength(2);
    expect(aside.querySelector('[data-soft]')).toHaveAttribute('data-edge', 'A-4->A-2');
  });

  it('shows the headline and the sentence of an issue in flight (PAN-8028)', async () => {
    mount();
    const why = within(await openRow('A-1')).getByTestId('backlog-why');
    const words = issueStateWords({ derived: LIVE_DERIVED['A-1'], standing: null, now: 0 });
    expect(why).toHaveTextContent(`${words.headline}.`);
    expect(why).toHaveTextContent(words.sentence);
  });

  it('confirms a guessed dependency', async () => {
    mount();
    fireEvent.click(within(await openRow('A-2')).getByTestId('confirm-guess'));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/backlog/sequence/dependency', body: { from: 'A-4', to: 'A-2', action: 'add' } }]));
    expect(toast.success).toHaveBeenCalledWith('A-2 now waits for A-4', undefined);
  });

  it('rejects a dependency the sequencer or an issue stated, without an undo, and adds one', async () => {
    mount();
    const aside = await openRow('A-2');
    fireEvent.click(within(aside).getByRole('button', { name: 'Not needed' }));
    await waitFor(() => expect(posts[0]!.body).toEqual({ from: 'A-1', to: 'A-2', action: 'dismiss' }));
    expect(toast.success).toHaveBeenCalledWith('A-2 no longer waits for A-1', undefined);
    await waitFor(() => expect(within(aside).getByLabelText('Add an issue that must land first')).toBeEnabled());
    fireEvent.change(within(aside).getByLabelText('Add an issue that must land first'), { target: { value: 'A-5' } });
    await waitFor(() => expect(posts[1]!.body).toEqual({ from: 'A-5', to: 'A-2', action: 'add' }));
    expect(toast.success).toHaveBeenLastCalledWith('A-2 now waits for A-5', { action: expect.objectContaining({ label: 'Undo' }) });
  });

  it('shows why a correction was refused', async () => {
    mount();
    const aside = await openRow('A-2');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'dependency cycle: A-5 → A-2 → A-5' }, { status: 409 }));
    fireEvent.change(within(aside).getByLabelText('Add an issue that must land first'), { target: { value: 'A-5' } });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nothing changed: dependency cycle: A-5 → A-2 → A-5'));
  });

  it('takes an issue out of a code area and puts it into another', async () => {
    mount();
    const aside = await openRow('A-3');
    expect(aside).toHaveTextContent('From the files in its plan, held by A-1');
    fireEvent.click(within(aside).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(posts[0]).toEqual({ url: '/api/backlog/sequence/zone-membership', body: { issueId: 'A-3', zone: 'map', action: 'exclude' } }));
    await waitFor(() => expect(within(aside).getByLabelText('Add a code area')).toBeEnabled());
    fireEvent.change(within(aside).getByLabelText('Add a code area'), { target: { value: 'nav' } });
    await waitFor(() => expect(posts[1]!.body).toEqual({ issueId: 'A-3', zone: 'nav', action: 'add' }));
  });

  it('follows a map box, goes back, opens the whole epic and closes', async () => {
    const onIssueAction = mount();
    fireEvent.click(within(await openRow('A-2')).getAllByTestId('map-box').find((box) => box.dataset.issueId === 'A-4')!);
    expect(panel()).toHaveAttribute('aria-label', 'A-4 details');
    fireEvent.click(within(panel()).getByRole('button', { name: 'Back to A-2' }));
    fireEvent.click(within(panel()).getByRole('button', { name: 'Full map' }));
    const map = screen.getByTestId('backlog-full-map');
    expect(map).toHaveTextContent('A-9 Title A-9');
    fireEvent.click(within(map).getByRole('button', { name: 'Only A-2' }));
    expect(map).toHaveTextContent('Around A-2');
    fireEvent.click(within(map).getByRole('button', { name: 'Back to the list' }));
    fireEvent.click(within(panel()).getByRole('button', { name: 'Open issue' }));
    expect(onIssueAction).toHaveBeenCalledWith('A-2', 'modal');
    fireEvent.click(within(panel()).getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('backlog-issue-panel')).toBeNull();
  });

  it('does not claim that nothing changed when the server gives no answer', async () => {
    mount();
    const aside = await openRow('A-2');
    vi.mocked(fetch).mockRejectedValueOnce(new Error('network'));
    fireEvent.click(within(aside).getByRole('button', { name: 'Not needed' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('may or may not be saved')));
    await waitFor(() => expect(reads.filter((url) => url === '/api/backlog/sequence').length).toBeGreaterThan(1));
  });

  it('adds the issue to the picked project\'s order book in the chosen lane', async () => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => (init?.method !== 'POST' && String(input).startsWith('/api/orders')
      ? Response.json({ books: [{ id: 'b1', name: 'December', status: 'ready', phase: 'queued', items: [] }] }) : answer(input, init)));
    mount();
    fireEvent.click(await within(await openRow('A-4')).findByRole('button', { name: 'One at a time' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/orders/b1/items?project=demo', body: { item: { issue: 'A-4', lane: 'B' } } }]));
  });

  it('closes an issue that could be closed, after a confirmation', async () => {
    mount();
    fireEvent.click(within(await openRow('A-6')).getByRole('button', { name: 'Close issue…' }));
    expect(posts).toEqual([]);
    fireEvent.click(await screen.findByRole('button', { name: 'Close the issue' }));
    await waitFor(() => expect(posts.map((post) => post.url)).toEqual(['/api/issues/A-6/close']));
  });

  it('releases a planned issue', async () => {
    mount();
    fireEvent.click(within(await openRow('A-5')).getByRole('button', { name: 'Release, start in its turn' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/backlog/sequence/labels', body: { issueId: 'A-5', ready: true, released: true } }]));
  });
});

describe('Backlog page: header actions', () => {
  const menu = async (name: string) => {
    await screen.findByTestId('backlog-facts');
    fireEvent.click(screen.getByRole('button', { name: 'More backlog actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name }));
  };

  it('deletes the ranking only after a confirmation', async () => {
    mount();
    await menu('Delete the ranking…');
    expect(posts).toEqual([]);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete the ranking' }));
    await waitFor(() => expect(posts.map((post) => post.url)).toEqual(['/api/backlog/sequence/clear']));
  });

  it('adds a code area with an id made from its name', async () => {
    mount();
    await menu('Edit code areas…');
    fireEvent.change(await screen.findByLabelText('Name of new area'), { target: { value: 'Saved Lists' } });
    fireEvent.change(screen.getByLabelText('Paths of new area'), { target: { value: 'app/lists/**, server/lists/**' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(posts).toEqual([{
      url: '/api/backlog/sequence/zones',
      body: { action: 'create', id: 'saved-lists', title: 'Saved Lists', paths: ['app/lists/**', 'server/lists/**'], project: 'demo' },
    }]));
  });

  it('reads each source once and leaves the order books without a refresh interval', async () => {
    mount();
    await screen.findByTestId('backlog-facts');
    expect(reads.filter((url) => url === '/api/backlog/sequence')).toHaveLength(1);
    expect(reads.filter((url) => url.startsWith('/api/orders'))).toContain('/api/orders?project=demo');
  });
});

describe('Backlog page: the read after a pass (PAN-7920)', () => {
  afterEach(() => vi.useRealTimers());

  // The app keeps a read fresh for 30 s. With 0, a second visit reads anyway and proves nothing.
  const appClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  const sequenceReads = () => reads.filter((url) => url === '/api/backlog/sequence').length;
  // `findBy` and `waitFor` stand still under fake timers.
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  async function open(client: QueryClient) {
    mount(vi.fn(), client);
    await advance(10);
  }

  const actions = [
    {
      action: 'rank',
      delay: 2000,
      answer: { ...SEQUENCE, nodes: [], edges: [] },
      click: async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Rank the backlog' }));
        await advance(10);
      },
    },
    {
      action: 'delete',
      delay: 500,
      answer: SEQUENCE,
      click: async () => {
        fireEvent.click(screen.getByRole('button', { name: 'More backlog actions' }));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete the ranking…' }));
        await advance(10);
        fireEvent.click(screen.getByRole('button', { name: 'Delete the ranking' }));
        await advance(10);
      },
    },
  ];

  it.each(actions)('reads the ranking again while the page is open ($action)', async ({ delay, answer, click }) => {
    sequence = answer;
    vi.useFakeTimers();
    await open(appClient());
    await click();
    expect(posts).toHaveLength(1);
    expect(sequenceReads()).toBe(1);
    await advance(delay);
    expect(sequenceReads()).toBe(2);
  });

  it.each(actions)('sends nothing after the page is closed, and reads the new ranking on return ($action)', async ({ delay, answer, click }) => {
    sequence = answer;
    vi.useFakeTimers();
    const client = appClient();
    await open(client);
    await click();
    expect(posts).toHaveLength(1);
    cleanup();
    await advance(delay);
    expect(sequenceReads()).toBe(1);
    await open(client);
    expect(sequenceReads()).toBe(2);
  });

  it('reads the ranking again when a running pass ends', async () => {
    let running = true;
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => (String(input).startsWith('/api/backlog/sequencer-status')
      ? Response.json({ running, total: 1, processed: 0, startedAt: null })
      : answer(input, init)));
    vi.useFakeTimers();
    await open(appClient());
    expect(sequenceReads()).toBe(1);
    running = false;
    await advance(3000);
    expect(sequenceReads()).toBe(2);
  });
});
