import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { navigateToBacklogMap } from '../../components/backlog/backlogMapAddress';
import { DialogProvider } from '../../components/DialogProvider';
import { useStartIssueDialogStore } from '../../components/Stage/HomePane/startIssueDialogStore';
import { child, guess, inZones, needs, node, ZONES } from '../../components/backlog/page/__tests__/fixture';
import { LIVE_DERIVED } from '../../components/backlog/page/__tests__/liveShapes';
import type { SequenceResponse } from '../../components/backlog/sequence';
import { PLAN_AND_START } from '../../lib/issueStateWords';
import { useConnectionState } from '../../lib/connectionState';
import { writePlaces, type Place } from '../../lib/listPlaces';
import { registerDrawerHost } from '../../lib/openIssue';
import { usePlanDialog } from '../../lib/planDialogStore';
import { useDashboardStore } from '../../lib/store';
import { BacklogSequencerPage } from '../BacklogSequencerPage';

vi.mock('../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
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

const FORECAST = {
  n: 2,
  inFlight: [{ issue: 'A-1', title: 'Title A-1', size: 'M' }],
  waves: [[{ issue: 'A-4', title: 'Title A-4', size: 'M' }]],
  lanes: { makespan: 2, blocks: [{ issue: 'A-4', title: 'Title A-4', size: 'M', lane: 0, start: 0, end: 2 }] },
};

let posts: Array<{ url: string; body: Record<string, unknown> }>;
let sequence: SequenceResponse;
let reads: string[];

let unregister: () => void;

function mount(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(
    <QueryClientProvider client={client}>
      <DialogProvider><BacklogSequencerPage /></DialogProvider>
    </QueryClientProvider>,
  );
}
const row = (issueId: string) => document.querySelector<HTMLElement>(`[data-testid$="-row"][data-issue-id="${issueId}"]`)!;
const drawer = () => useDashboardStore.getState().drawer;

beforeEach(() => {
  window.history.replaceState({}, '', '/backlog');
  useConnectionState.setState({ liveSnapshot: true });
  unregister = registerDrawerHost();
  posts = [];
  reads = [];
  sequence = SEQUENCE;
  useDashboardStore.setState({
    issuesRaw: [], agentsById: {}, backendPanesById: {}, bootstrapComplete: true, drawer: { issueId: null, tab: 'overview' },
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
    if (url.startsWith('/api/backlog/forecast')) return Response.json(FORECAST);
    if (url.startsWith('/api/orders')) return Response.json({ books: [] });
    if (url.startsWith('/api/registered-projects')) return Response.json([{ key: 'demo', name: 'Demo', path: '/demo', issuePrefixes: ['A'] }, { key: 'other', name: 'Other', path: '/other', issuePrefixes: ['B'] }]);
    if (url.startsWith('/api/session-trees')) return Response.json({ trees: [] });
    if (url.startsWith('/api/issues/resource-allocated')) {
      return Response.json([{ issueId: 'A-1', title: 'Title A-1', branch: 'feature/a-1', status: 'in_progress', stateLabel: 'In Progress', agentStatus: 'running', projectName: 'Demo', projectPath: '/demo' }]);
    }
    return Response.json({});
  }));
});

afterEach(() => {
  unregister();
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
    expect(await screen.findByTestId('backlog-facts')).toHaveTextContent('Reading what is running');
    expect(screen.getByTestId('running-unknown')).toHaveTextContent('Reading what is running…');
    expect(screen.getByTestId('backlog-facts')).not.toHaveTextContent('No issue is in flight');
  });

  it('says that what is running is not known when the scan failed (PAN-7251)', async () => {
    withoutFeatures(scanned('failed'));
    setStore({}, true);
    mount();
    await waitFor(() => expect(screen.getByTestId('backlog-facts')).toHaveTextContent('What is running is not known'));
    expect(await screen.findByTestId('pipeline-empty')).toHaveTextContent('could not be read');
  });

  it('counts what is known so far while the project is not scanned (PAN-7251)', async () => {
    withoutFeatures(scanned('waiting'));
    setStore(LIVE_DERIVED, true);
    mount();
    await waitFor(() => expect(screen.getByTestId('backlog-facts')).toHaveTextContent('1 building · 2 in review · 1 to merge so far'));
  });
});

describe('Backlog page: the rows stay while the page reads (PAN-8285)', () => {
  const issues = (testId: string) => screen.queryAllByTestId(testId).map((entry) => entry.dataset.issueId);
  const chip = (key: string) => screen.getByTestId(`backlog-chip-${key}`).textContent;
  const lane = (key: string) => document.querySelector(`[data-phase-group="${key}"]`)?.firstElementChild?.textContent;
  const inProgress = () => screen.getByTestId('backlog-facts').querySelector('[data-fact="lanes"]')?.textContent;
  // At the last visit A-5 was being built and A-1 was in review.
  const lastVisit = () => writePlaces('backlog:*', [
    { group: 'above', rows: [{ key: 'facts' }] }, { group: 'building', rows: [{ key: 'A-5' }] }, { group: 'review', rows: [{ key: 'A-1' }] },
  ]);

  it('counts each issue once, in the group where it stands, and then in its own', async () => {
    lastVisit();
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'A-1': LIVE_DERIVED['A-1'], 'A-5': { issueId: 'A-5', state: 'planned' } } } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    useConnectionState.setState({ liveSnapshot: false });
    mount();
    await waitFor(() => expect(issues('backlog-row')).toContain('A-2'));
    await waitFor(() => expect(row('A-1')).toHaveTextContent('Building'));
    expect(issues('pipeline-row')).toEqual(['A-5', 'A-1']);
    expect(issues('backlog-row')).not.toContain('A-5');
    expect([lane('building'), lane('review'), chip('notReleased')]).toEqual(['Building · 1', 'In review · 1', 'Not released0']);
    expect(inProgress()).toBe('2 in progress1 building · 1 in review');

    act(() => useConnectionState.setState({ liveSnapshot: true }));
    await waitFor(() => expect(issues('pipeline-row')).toEqual(['A-1']));
    expect([lane('building'), lane('review'), chip('notReleased')]).toEqual(['Building · 1', undefined, 'Not released1']);
    expect(inProgress()).toBe('1 in progress1 building');
  });

  it('says how many places will change while the mouse is over the rows, and a filter changes them at once', async () => {
    lastVisit();
    useConnectionState.setState({ liveSnapshot: false });
    mount();
    await waitFor(() => expect(row('A-1')).toHaveTextContent('Building'));
    fireEvent.pointerMove(row('A-1'), { pointerType: 'mouse' });
    act(() => useConnectionState.setState({ liveSnapshot: true }));
    expect((await screen.findByTestId('list-changes')).textContent).toBe('2 changes · Show');
    expect(issues('pipeline-row')).toEqual(['A-5', 'A-1']);
    fireEvent.change(screen.getByLabelText('Filter issues by id or title'), { target: { value: 'title a' } });
    expect(issues('pipeline-row')).toEqual(['A-1']);
    expect(screen.queryByTestId('list-changes')).toBeNull();
  });
});

describe('Backlog page: the rows are filled before the sequence answers (PAN-8573)', () => {
  const cells = (id: string) => ['id', 'title', 'status'].map((cell) => row(id).querySelector(`[data-cell="${cell}"]`)!.textContent);
  /** The sequence, and so the name of the project, never comes. */
  const mountWithoutSequence = (store: object) => {
    const other = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => (String(input).startsWith('/api/backlog/sequence') ? new Promise<Response>(() => {}) : other(input, init)));
    useDashboardStore.setState(store as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    useConnectionState.setState({ liveSnapshot: false });
    mount();
  };
  const remember = (...rows: Place[]) => writePlaces('backlog:*', [{ group: 'building', rows }]);

  it('from the live states', () => {
    remember({ key: 'A-1', title: 'Last title', word: 'In review' });
    mountWithoutSequence({ issuesRaw: [{ id: 'A-1', identifier: 'A-1', title: 'Live title', status: 'Todo' }] });
    expect(cells('A-1')).toEqual(['A-1', 'Live title', 'Building']);
    expect(row('A-1')).not.toHaveAttribute('data-kept');
    expect(screen.getByRole('region', { name: 'Building lane' }).firstElementChild).toHaveTextContent('Building · 1');
  });

  it('from the memory while nothing live is here, dimmed, in no count, and with nothing but its issue to open', () => {
    remember({ key: 'A-1', title: 'Last title', word: 'In review' }, { key: 'A-2' });
    mountWithoutSequence({ derivedIssueStateByIssueId: {}, bootstrapComplete: false });
    expect(cells('A-1')).toEqual(['A-1', 'Last title', 'In review']);
    expect(cells('A-2')).toEqual(['A-2', 'Reading…', '–']);
    for (const id of ['A-1', 'A-2']) {
      expect(row(id)).toHaveAttribute('data-kept', 'true');
      expect(row(id)).toHaveAttribute('title', 'As this browser last showed it');
      expect(within(row(id)).queryByRole('button')).toBeNull();
    }
    expect(screen.getByRole('region', { name: 'Building lane' }).firstElementChild).toHaveTextContent('Building · –');
    fireEvent.click(row('A-1'));
    expect(drawer().issueId).toBe('A-1');
  });
});

describe('Backlog page: a click opens the drawer (PAN-8032)', () => {
  const filter = () => screen.getByLabelText('Filter issues by id or title');
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const inRow = (issueId: string) => async (part: string) => row(issueId).querySelector<HTMLElement>(`[data-cell="${part}"] a`)!;
  /** The number is a part of the title line of a box. */
  const inBox = (box: HTMLElement, issueId: string, part: string) => {
    const number = within(box).getByText(issueId);
    return part === 'id' ? number : number.parentElement!;
  };
  const inForecast = (shape: string) => async (part: string) => {
    press('Forecast');
    fireEvent.click(await screen.findByRole('button', { name: shape }));
    const place = shape === 'Waves' ? screen.getByRole('region', { name: 'Wave 1' }) : screen.getByTestId('forecast-lanes');
    return inBox(within(place).getByRole('link'), 'A-4', part);
  };
  const inMap = async (part: string) => {
    act(() => navigateToBacklogMap('demo', 'A-2'));
    return inBox((await screen.findAllByTestId('map-box')).find((box) => box.dataset.issueId === 'A-1')!, 'A-1', part);
  };
  const places: Array<[string, string, (part: string) => Promise<HTMLElement>]> = [
    ['a backlog row', 'A-2', inRow('A-2')],
    ['a lane row', 'A-1', inRow('A-1')],
    ['a block of the Waves', 'A-4', inForecast('Waves')],
    ['a block of the Lanes', 'A-4', inForecast('Lanes')],
    ['a box of the map', 'A-1', inMap],
  ];

  it.each(places.flatMap(([place, issueId, find]) => ['title', 'id'].map((part) => [place, part, issueId, find] as const)))('%s, pressed on its %s; the page keeps its filter', async (place, part, issueId, find) => {
    mount();
    await waitFor(() => expect(row('A-1')).not.toBeNull());
    fireEvent.change(filter(), { target: { value: 'title a' } });
    fireEvent.click(await find(part));
    expect(drawer().issueId).toBe(issueId);
    expect(screen.queryByRole('complementary')).toBeNull();
    if (place === 'a box of the map') press('Back to the list');
    else press('What starts next');
    expect(filter()).toHaveValue('title a');
  });

  it('"Decide" opens the Overview, where the objection stands; the other row buttons leave the drawer closed', async () => {
    sequence = { ...SEQUENCE, nodes: [...SEQUENCE.nodes, node('A-7', { state: { objection: true } }), node('A-8', { state: { parked: true } })] };
    mount();
    await waitFor(() => expect(row('A-7')).not.toBeNull());
    fireEvent.click(within(row('A-5')).getByRole('button', { name: 'Start' }));
    expect(useStartIssueDialogStore.getState()).toMatchObject({ open: true, query: 'A-5' });
    fireEvent.click(within(row('A-6')).getByRole('button', { name: PLAN_AND_START }));
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('A-6');
    fireEvent.click(within(row('A-8')).getByRole('button', { name: 'Unpark' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/backlog/sequence/labels', body: { issueId: 'A-8', parked: false } }]));
    expect(drawer().issueId).toBeNull();
    fireEvent.click(within(row('A-7')).getByRole('button', { name: 'Decide' }));
    expect(drawer()).toMatchObject({ issueId: 'A-7', tab: 'overview' });
  });
});

describe('Backlog page: the full map by its address (PAN-8032)', () => {
  const map = () => screen.findByTestId('backlog-full-map');
  const boxes = () => screen.getAllByTestId('map-box').map((box) => box.dataset.issueId).sort();
  const go = (address: string) => window.history.replaceState({}, '', address);

  it('shows the whole epic, only the issue, and the list again', async () => {
    go('/backlog?project=demo&map=a-2');
    mount();
    expect(await map()).toHaveTextContent('The whole epic');
    expect(boxes()).toEqual(['A-1', 'A-2']);
    fireEvent.click(screen.getByRole('button', { name: 'Only A-2' }));
    expect(await map()).toHaveTextContent('Around A-2');
    expect(boxes()).toEqual(['A-1', 'A-2', 'A-4']);
    fireEvent.click(screen.getByRole('button', { name: 'Whole epic' }));
    expect(boxes()).toEqual(['A-1', 'A-2']);
    fireEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(row('A-2')).not.toBeNull();
    expect(window.location.search).toBe('?project=demo');
  });

  it('opens the issue that waits from a guess', async () => {
    go('/backlog?map=A-2');
    mount();
    await map();
    fireEvent.click(screen.getByRole('button', { name: 'Only A-2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guess' }));
    expect(drawer().issueId).toBe('A-2');
  });

  it.each(['A-50', 'A-99'])('shows the list for %s, which is not ranked', async (issueId) => {
    go(`/backlog?map=${issueId}`);
    mount();
    await waitFor(() => expect(row('A-2')).not.toBeNull());
    expect(screen.queryByTestId('backlog-full-map')).toBeNull();
  });

  it('comes from the drawer over the Forecast, and Back leaves it', async () => {
    mount();
    await waitFor(() => expect(row('A-2')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Forecast' }));
    act(() => navigateToBacklogMap('demo', 'A-2'));
    expect(await map()).toBeInTheDocument();
    go('/backlog');
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
    expect(screen.queryByTestId('backlog-full-map')).toBeNull();
    expect(row('A-2')).not.toBeNull();
  });

  it.each<[string, () => void]>([
    ['the Forecast', () => fireEvent.click(screen.getByRole('button', { name: 'Forecast' }))],
    ['a fact', () => fireEvent.click(screen.getByTestId('backlog-facts').querySelector('[data-fact="waiting"]')!)],
    ['another project', () => fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'other' } })],
  ])('%s clears it', async (_name, leave) => {
    go('/backlog?map=A-2');
    mount();
    await map();
    await screen.findByRole('option', { name: 'Other' });
    leave();
    expect(screen.queryByTestId('backlog-full-map')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('map')).toBeNull();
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
    mount(client);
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
