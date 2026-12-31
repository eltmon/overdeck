import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';

import { HomePage } from './HomePage';
import { DialogProvider } from '../components/DialogProvider';
import { usePlannedBacklogVisibility } from '../hooks/usePlannedBacklogVisibility';
import { NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../lib/needsYouPush';
import { useDashboardStore } from '../lib/store';

const selectorMocks = vi.hoisted(() => ({
  needsYou: [] as Array<Record<string, unknown>>,
  working: {
    count: 0,
    byRole: { planning: 0, building: 0, review: 0, test: 0, conversation: 0, other: 0 },
    rows: [] as unknown[],
  },
}));

// Home's status line reads the same selectors as the top bar (PAN-5292 FR-E8).
vi.mock('../lib/selectors/needsYou', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/selectors/needsYou')>()),
  useNeedsYouItems: () => selectorMocks.needsYou,
}));
vi.mock('../lib/selectors/agentsWorking', () => ({
  useAgentsWorking: () => selectorMocks.working,
}));

vi.mock('../components/home/HomeComposer', () => ({
  HomeComposer: ({ mode }: { mode: string }) => <div data-testid="home-composer" data-mode={mode} />,
}));

function makeAgent(overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return {
    id: 'agent-1',
    issueId: 'PAN-1204',
    status: 'running',
    ...overrides,
  };
}

function resetDashboardStore() {
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    drawer: { issueId: null, tab: 'overview' },
    bootstrapComplete: false,
    snapshotTimestamp: null,
  });
}

const PASSING_PREREQUISITES = {
  platform: 'linux',
  allRequiredFound: true,
  checks: [{ id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } }],
  auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null },
  memory: { availableGb: 31.2, warnGb: 4, low: false },
};

/** URL-routed fetch stub for Home. Every Home query gets a valid response by
 *  default (empty project list, empty registry, zero cost, passing setup);
 *  per-test overrides swap in specific bodies or error Responses. */
function homeFetchStub(overrides: Record<string, unknown> = {}): typeof fetch {
  const routes: Record<string, unknown> = {
    '/api/registry/features': { entries: [] },
    '/api/metrics/summary': { today: { totalCost: 0 } },
    '/api/issues/resource-allocated?scan=1&kept=1': [],
    '/api/registered-projects': [],
    '/api/prerequisites': PASSING_PREREQUISITES,
    ...overrides,
  };
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const match = routes[url];
    if (match instanceof Response) return match;
    if (match !== undefined) return Response.json(match);
    return Response.json({ entries: [] });
  }) as unknown as typeof fetch;
}

function homeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function renderHomePage(props: Parameters<typeof HomePage>[0] = {}, client = homeQueryClient()) {

  // HomePage's rows use useSimpleActions, whose useAlert needs a DialogProvider.
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <HomePage {...props} />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

const ISSUE = (identifier: string, title: string, state = 'in_progress') => ({
  id: identifier, identifier, title, status: 'In Progress', priority: 2, labels: [], url: '', state,
});

beforeEach(() => {
  selectorMocks.needsYou = [];
  selectorMocks.working = {
    count: 0,
    byRole: { planning: 0, building: 0, review: 0, test: 0, conversation: 0, other: 0 },
    rows: [],
  };
  resetDashboardStore();
  usePlannedBacklogVisibility.setState({ showPlannedBacklog: true });
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('HomePage', () => {
  it('renders the status line from live read-model and metrics state', async () => {
    vi.stubGlobal('fetch', homeFetchStub({ '/api/metrics/summary': { today: { totalCost: 12.345 } } }));
    useDashboardStore.setState({
      issuesRaw: [ISSUE('PAN-1', 'Ready issue', 'in_review')],
      agentsById: {
        running: makeAgent({ id: 'running', status: 'running' }),
        paused: makeAgent({ id: 'paused', issueId: 'PAN-3', status: 'stopped', paused: true }),
      },
      derivedIssueStateByIssueId: {
        'PAN-1': {
          issueId: 'PAN-1',
          state: 'ready',
          pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
        },
        'PAN-2': { issueId: 'PAN-2', state: 'merged' },
        'PAN-3': { issueId: 'PAN-3', state: 'working', attention: 'needs-you' },
      },
    });
    selectorMocks.working = {
      count: 3,
      byRole: { planning: 1, building: 2, review: 0, test: 0, conversation: 0, other: 0 },
      rows: [],
    };
    // Two items from the shared selector, though the store marks only PAN-3 needs-you.
    selectorMocks.needsYou = [
      { key: 'issue:PAN-3', kind: 'issue', title: 'PAN-3', ask: 'Answer it', open: vi.fn(), issueId: 'PAN-3' },
      { key: 'flywheel:abc', kind: 'flywheel', title: 'Decide', ask: 'Decide it', open: vi.fn() },
    ];

    renderHomePage({ now: new Date('2026-05-25T12:00:00.000Z') });

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('How can I help you?');
    expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent('2need you');
    expect(screen.getByTestId('home-status-working')).toHaveTextContent('3agents working');
    expect(screen.getByTestId('home-status-paused')).toHaveTextContent('1paused');
    expect(screen.getByTestId('home-status-ready')).toHaveTextContent('1ready to merge');
    expect(await screen.findByTestId('home-status-cost')).toHaveTextContent('$12.35today');
    expect(await screen.findByTestId('home-status-free')).toHaveTextContent('31.2GB free');
    expect(screen.getByText('3 agents · 1 planning · 2 building · 1 paused')).toBeInTheDocument();
    expect(screen.queryByTestId('home-status-not-checked')).not.toBeInTheDocument();
    expect(screen.queryByTestId('home-status-not-readable')).not.toBeInTheDocument();
  });

  it('says beside the total how many projects were not checked lately (PAN-7680)', () => {
    vi.stubGlobal('fetch', homeFetchStub());
    const projects = (count: number, key: string) => Array.from({ length: count }, (_, i) => ({ key: `${key}${i}`, name: `${key}${i}` }));
    selectorMocks.needsYou = Array.from({ length: 7 }, (_, i) => ({ key: `issue:PAN-${i}`, kind: 'issue', title: `PAN-${i}`, ask: 'Answer it', open: vi.fn(), issueId: `PAN-${i}` }));
    useNeedsYouPush.setState({ gaps: { ...NO_ISSUE_STATE_GAPS, old: projects(93, 'old'), unreadable: projects(1, 'broken') } });
    try {
      renderHomePage();
      expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent('7need you');
      expect(screen.getByTestId('home-status-not-checked')).toHaveTextContent('93projects not checked lately');
      expect(screen.getByTestId('home-status-not-readable')).toHaveTextContent('1project could not be checked');
    } finally {
      useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS });
    }
  });

  it('scrolls from the count "could not be checked" to the names, also on an otherwise empty Home (PAN-7746)', () => {
    vi.stubGlobal('fetch', homeFetchStub());
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    useNeedsYouPush.setState({ gaps: { ...NO_ISSUE_STATE_GAPS, unreadable: [{ key: 'orca', name: 'orca' }] } });
    try {
      renderHomePage();
      fireEvent.click(screen.getByTestId('home-status-not-readable'));
      const needs = document.getElementById('home-needs')!;
      expect(scrollIntoView.mock.contexts).toEqual([needs]);
      expect(needs).toContainElement(screen.getByRole('button', { name: 'orca' }));
    } finally {
      useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS });
    }
  });

  it('counts only holds on open issues as paused (PAN-5466)', () => {
    vi.stubGlobal('fetch', homeFetchStub({}));
    useDashboardStore.setState({
      agentsById: {
        held: makeAgent({ id: 'held', issueId: 'PAN-10', status: 'stopped', paused: true, pausedReason: 'operator hold' }),
        merged: makeAgent({ id: 'merged', issueId: 'PAN-11', status: 'stopped', paused: true }),
        closed: makeAgent({ id: 'closed', issueId: 'PAN-12', status: 'stopped', paused: true }),
        noDerivedState: makeAgent({ id: 'noDerivedState', issueId: 'PAN-13', status: 'stopped', paused: true }),
        closeOut: makeAgent({
          id: 'closeOut',
          issueId: 'PAN-14',
          status: 'stopped',
          paused: true,
          pausedReason: 'awaiting close-out (verify on main)',
        }),
        notPaused: makeAgent({ id: 'notPaused', issueId: 'PAN-10', status: 'running' }),
      },
      derivedIssueStateByIssueId: {
        'PAN-10': { issueId: 'PAN-10', state: 'working' },
        'PAN-11': { issueId: 'PAN-11', state: 'merged' },
        'PAN-12': { issueId: 'PAN-12', state: 'closed' },
        'PAN-14': { issueId: 'PAN-14', state: 'in-review' },
      },
    });

    renderHomePage();

    expect(screen.getByTestId('home-status-paused')).toHaveTextContent('1paused');
    expect(screen.getAllByTestId('advanced-paused-row')).toHaveLength(1);
  });

  it('formats the cost through the display-currency formatter', async () => {
    vi.stubGlobal('fetch', homeFetchStub({ '/api/metrics/summary': { today: { totalCost: 10.77 } } }));
    renderHomePage();
    expect(await screen.findByTestId('home-status-cost')).toHaveTextContent('$10.77today');
  });

  it('leaves the cost out when the metrics summary is absent', async () => {
    vi.stubGlobal('fetch', homeFetchStub({ '/api/metrics/summary': new Response(null, { status: 500 }) }));
    renderHomePage();
    expect(await screen.findByTestId('home-status-free')).toBeInTheDocument();
    expect(screen.queryByTestId('home-status-cost')).not.toBeInTheDocument();
  });

  it('renders the alert, then the sections in FR-4 order', async () => {
    vi.stubGlobal('fetch', homeFetchStub());
    const recent = new Date().toISOString();
    useDashboardStore.setState({
      issuesRaw: [ISSUE('PAN-1', 'Ready issue', 'in_review'), ISSUE('PAN-4', 'Finished issue', 'done')],
      agentsById: { done: makeAgent({ id: 'done', issueId: 'PAN-4', status: 'stopped', lastActivity: recent }) },
      derivedIssueStateByIssueId: {
        'PAN-1': { issueId: 'PAN-1', state: 'ready', pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true } },
        'PAN-4': { issueId: 'PAN-4', state: 'merged', pr: { url: 'https://github.com/o/r/pull/9028', number: 9028, reviewState: 'approved', checks: 'green', mergeable: true } },
      },
      healthByIssueId: {
        'PAN-9': { projectId: 'overdeck', issueId: 'PAN-9', status: 'failing', reason: 'extract', detail: 'HTTP 401', updatedAt: recent },
      },
    } as never);
    selectorMocks.needsYou = [{ key: 'flywheel:abc', kind: 'flywheel', title: 'Decide', ask: 'Decide it', open: vi.fn() }];

    renderHomePage();

    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Needs you',
      'Ready for a go-ahead',
      'Working now',
      'Finished this week',
      'Projects',
      'Memory activity',
    ]);
    const alert = screen.getByTestId('home-memory-failure');
    const needs = document.getElementById('home-needs')!;
    expect(alert.compareDocumentPosition(needs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('PR #9028')).toBeInTheDocument();
    expect(await screen.findByTestId('home-setup-strip')).toBeInTheDocument();
  });

  // PAN-8132: a Windows server has the same setup as every other one.
  it.each([
    ['the Set up strip on a Windows server whose setup passes', true],
    ['the setup card on a Windows server whose setup fails', false],
  ])('shows %s', (_name, found) => {
    const report = {
      ...PASSING_PREREQUISITES,
      platform: 'win32',
      checks: PASSING_PREREQUISITES.checks.map((check) => ({ ...check, found })),
    };
    vi.stubGlobal('fetch', homeFetchStub({ '/api/prerequisites': report }));
    const client = homeQueryClient();
    client.setQueryData(['prerequisites'], report);

    renderHomePage({}, client);

    expect(document.querySelector('[data-component="get-set-up-card"]') !== null).toBe(!found);
    expect(screen.queryByTestId('home-setup-strip') !== null).toBe(found);
  });

  it('drops the tiles, the Activity Feed and the Knowledge Registry', () => {
    vi.stubGlobal('fetch', homeFetchStub());
    renderHomePage();
    expect(document.querySelector('[aria-label="Home summary"]')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Activity Feed' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Knowledge Registry' })).not.toBeInTheDocument();
    expect(screen.queryByText('System briefing')).not.toBeInTheDocument();
  });

  it('shows Projects, the Pipeline placeholder and Memory activity on a fresh install', () => {
    vi.stubGlobal('fetch', homeFetchStub());
    renderHomePage();
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Projects', 'Pipeline', 'Memory activity']);
    expect(screen.getByText('Needs you, Ready, Working and Finished appear here once an issue is moving.')).toBeInTheDocument();
  });

  it('is not fresh while a workspace rollup has a memory status (D-7)', () => {
    vi.stubGlobal('fetch', homeFetchStub());
    useDashboardStore.setState({
      statusByIssueId: { 'PAN-7': { headline: 'Waiting on a caching decision', summary: 'Summary' } },
    } as never);
    renderHomePage();
    expect(screen.queryByText('Needs you, Ready, Working and Finished appear here once an issue is moving.')).not.toBeInTheDocument();
    expect(screen.getByTestId('advanced-rollup-row')).toHaveTextContent('Waiting on a caching decision');
  });

  it('renders the home composer', async () => {
    vi.stubGlobal('fetch', homeFetchStub());
    renderHomePage();
    expect(await screen.findByTestId('home-composer')).toHaveAttribute('data-mode', 'advanced');
  });
});
