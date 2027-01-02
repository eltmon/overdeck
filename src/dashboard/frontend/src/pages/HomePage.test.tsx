/**
 * PAN-2908, PAN-6033, PAN-8034 — tests of Home, the one page for everybody.
 * Proves: sections render from real store state, one primary action per card,
 * pending input surfaces as an answerable question.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { DialogProvider } from '../components/DialogProvider';
import { HomePage } from './HomePage';
import { registerDrawerHost } from '../lib/openIssue';
import { useHomeColumns } from '../lib/homeColumns';
import { NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../lib/needsYouPush';
import { useDashboardStore } from '../lib/store';
import type { BackendPane, DerivedIssueState, DerivedIssueStateName, Issue } from '../types';
import { CODING_AGENT_CASES } from '../components/home/__tests__/codingAgentFixtures';

// Mutations attach the dashboard CSRF header (PAN-4670); skip the session fetch.
vi.mock('../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test-csrf' })),
}));

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: overrides.identifier ?? 'PAN-1',
    identifier: 'PAN-1',
    title: 'Set up PostHog product analytics',
    status: 'In Progress',
    priority: 2,
    labels: [],
    url: 'https://github.com/eltmon/overdeck/issues/1',
    state: 'in_progress',
    ...overrides,
  } as Issue;
}

function makeAgent(overrides: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work', ...overrides };
}

const derived = (state: DerivedIssueStateName, over: Partial<DerivedIssueState> = {}): DerivedIssueState => ({
  issueId: 'PAN-1',
  state,
  ...over,
});

const OPEN_PR = { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'green' as const, mergeable: true };

const workPane = (state: BackendPane['state'] = 'working'): BackendPane => ({
  id: 'pane-work', issue: 'PAN-1', role: 'work', harness: 'claude-code', model: 'claude-opus-5', state,
});

function seed({ issues = [], agents = {}, derivedState, panes = [] }: {
  issues?: Issue[];
  agents?: Record<string, AgentSnapshot>;
  derivedState?: DerivedIssueState;
  panes?: BackendPane[];
}) {
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    issuesRaw: issues,
    agentsById: agents,
    derivedIssueStateByIssueId: derivedState ? { 'PAN-1': derivedState } : {},
    backendPanesById: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
  } as never);
}

function renderWithProviders(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <DialogProvider>{ui}</DialogProvider>
    </QueryClientProvider>,
  );
}

describe('HomePage', () => {
  beforeEach(() => {
    // ModelPicker (Home composer) fetches model catalogs on mount.
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/settings/available-models') return Response.json({});
      if (url === '/api/settings/openrouter/models') return Response.json({ models: [], favorites: [] });
      if (url === '/api/settings') return Response.json({ models: {} });
      if (url.includes('/api/settings/harness-policy')) return Response.json({ decisions: {} });
      if (url === '/api/issues/resource-allocated?scan=1&kept=1') return Response.json([]);
      if (url === '/api/registered-projects') return Response.json([{ key: 'overdeck', name: 'overdeck', path: '/tmp' }]);
      if (url === '/api/prerequisites') return Response.json({ platform: 'linux', allRequiredFound: true, checks: [] });
      if (url === '/api/conversations/pending-input') return Response.json([]);
      if (url === '/api/conversations') return Response.json([]);
      return Response.json({});
    }));
  });
  it('renders the working section with progress for an in-progress issue', () => {
    seed({
      issues: [makeIssue({ taskCounts: { completed: 4, total: 13 } })],
      agents: { 'agent-pan-1': makeAgent() },
      derivedState: derived('working'),
      panes: [workPane()],
    });
    renderWithProviders(<HomePage />);
    expect(screen.getByText('Working now')).toBeInTheDocument();
    expect(screen.getByText('Set up PostHog product analytics')).toBeInTheDocument();
    expect(screen.getByText(/task 4 of 13/)).toBeInTheDocument();
    expect(screen.getByText('Building')).toBeInTheDocument();
    expect(screen.queryByText('Writing code')).toBeNull();
  });

  it('opens the drawer over Home, and the hover card goes with the click (PAN-8027)', () => {
    vi.useFakeTimers();
    const unregister = registerDrawerHost();
    try {
      seed({ issues: [makeIssue()], agents: { 'agent-pan-1': makeAgent() }, derivedState: derived('working'), panes: [workPane()] });
      renderWithProviders(<HomePage />);
      const title = screen.getByRole('link', { name: 'Set up PostHog product analytics' });
      const card = () => document.querySelector('[data-component="issue-peek"]');
      fireEvent.mouseEnter(title.parentElement!);
      act(() => { vi.advanceTimersByTime(400); });
      expect(card()).toHaveTextContent('It was started, but no agent works on it now.');

      fireEvent.click(title);
      expect(card()).toBeNull();
      expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
      expect(window.location.pathname).toBe('/');
    } finally {
      act(() => useDashboardStore.getState().closeIssue());
      unregister();
      vi.useRealTimers();
    }
  });

  it('surfaces a pending question in Needs you with an answer input', () => {
    seed({
      issues: [makeIssue()],
      agents: {
        'agent-pan-1': makeAgent({
          pendingInputCount: 1,
          pendingInputKinds: ['askUserQuestion'],
          pendingAskUserQuestion: {
            toolUseId: 'tu-1',
            askedAt: new Date().toISOString(),
            questions: [{ question: 'Which PostHog project should events go to?', options: [] }],
          },
        }),
      },
    });
    renderWithProviders(<HomePage />);
    expect(screen.getByText('Needs you')).toBeInTheDocument();
    expect(screen.getByText(/Which PostHog project/)).toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toBeInTheDocument();
  });

  it('shows ready-to-merge with exactly one primary Merge action', () => {
    seed({
      issues: [makeIssue({ state: 'in_review' })],
      derivedState: derived('ready', { pr: OPEN_PR }),
    });
    renderWithProviders(<HomePage />);
    expect(screen.getByText('Ready to merge')).toBeInTheDocument();
    const merges = screen.getAllByRole('button', { name: 'Merge to main' });
    expect(merges).toHaveLength(1);
  });

  it('renders the composer with the talk row', async () => {
    seed({ issues: [] });
    renderWithProviders(<HomePage />);
    // PAN-6032: the composer is the prompt editor's content-editable, inside the composer card.
    const input = await screen.findByTestId('home-composer-input');
    expect(input).toHaveAttribute('contenteditable', 'true');
    expect(within(screen.getByTestId('home-composer-card')).getByRole('button', { name: 'Other ways to send' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not sure yet? Talk it through first' })).toBeInTheDocument();
  });

  it('backlog issues do not clutter the home (not-started stays out)', () => {
    seed({ issues: [makeIssue({ state: 'backlog', title: 'Far-future idea' })] });
    renderWithProviders(<HomePage />);
    expect(screen.queryByText('Far-future idea')).not.toBeInTheDocument();
  });

  // PAN-5371: the shared selector does not count a plan-ready issue, so it
  // renders under Planned, not started and must not also be a Needs-you card.
  it('a planned issue shows under Planned, not started and is not a Needs-you card', () => {
    seed({
      issues: [makeIssue({ state: 'planned' })],
      derivedState: derived('planned'),
    });
    renderWithProviders(<HomePage />);
    const readyToStart = screen.getByTestId('home-ready-to-start');
    expect(within(readyToStart).getByText('Set up PostHog product analytics')).toBeInTheDocument();
    expect(within(readyToStart).getByRole('button', { name: 'Start work' })).toBeInTheDocument();
    // The default fetch stub's /api/disk-alert response can add a stray "Disk low"
    // card, so assert on keys rather than on the absence of any needs-you card.
    const keys = screen.queryAllByTestId('home-needs-you-row').map((el) => el.getAttribute('data-needs-you-key'));
    expect(keys).not.toContain('issue:PAN-1');
  });

  it('a pending question is one Needs-you card', () => {
    seed({
      issues: [makeIssue()],
      agents: {
        'agent-pan-1': makeAgent({
          pendingInputCount: 1,
          pendingInputKinds: ['askUserQuestion'],
          pendingAskUserQuestion: {
            toolUseId: 'tu-1',
            askedAt: new Date().toISOString(),
            questions: [{ question: 'Which PostHog project should events go to?', options: [] }],
          },
        }),
      },
    });
    renderWithProviders(<HomePage />);
    const cards = screen.queryAllByTestId('home-needs-you-row').filter((el) => el.getAttribute('data-needs-you-key') === 'issue:PAN-1');
    expect(cards).toHaveLength(1);
  });

  // ── PAN-6033: the one-sheet layout ─────────────────────────────────────
  function seedMany(issues: Issue[], agents: Record<string, AgentSnapshot>, derivedState: Record<string, DerivedIssueState>, panes: BackendPane[] = []) {
    useDashboardStore.setState({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: issues,
      agentsById: agents,
      derivedIssueStateByIssueId: derivedState,
      backendPanesById: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
    } as never);
  }

  function overrideFetch(routes: Record<string, unknown>) {
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      return url in routes ? Response.json(routes[url]) : base(input, init);
    }));
  }

  it('renders How can I help you? and the four sections in order', async () => {
    const now = new Date().toISOString();
    seedMany(
      [
        makeIssue({ identifier: 'PAN-1', title: 'Question issue' }),
        makeIssue({ identifier: 'PAN-2', title: 'Ready issue', state: 'in_review' }),
        makeIssue({ identifier: 'PAN-3', title: 'Working issue' }),
        makeIssue({ identifier: 'PAN-4', title: 'Finished issue', state: 'done' }),
      ],
      {
        'agent-pan-1': makeAgent({
          pendingInputCount: 1,
          pendingInputKinds: ['askUserQuestion'],
          pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: now, questions: [{ question: 'Which one?', options: [] }] },
        }),
        'agent-pan-3': makeAgent({ id: 'agent-pan-3', issueId: 'PAN-3' }),
        'agent-pan-4': makeAgent({ id: 'agent-pan-4', issueId: 'PAN-4', status: 'stopped', lastActivity: now }),
      },
      {
        'PAN-2': derived('ready', { issueId: 'PAN-2', pr: OPEN_PR }),
        'PAN-3': derived('working', { issueId: 'PAN-3' }),
        'PAN-4': derived('merged', { issueId: 'PAN-4', pr: OPEN_PR }),
      },
      [{ ...workPane(), id: 'pane-3', issue: 'PAN-3' }],
    );
    renderWithProviders(<HomePage />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('How can I help you?');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Needs you',
      'Ready when you are',
      'Working now',
      'Finished this week',
    ]);
    expect(screen.queryByText(/things? needs? you\./)).not.toBeInTheDocument();
    expect(await screen.findByTestId('home-setup-strip')).toBeInTheDocument();
    expect(document.querySelector('[data-component="get-set-up-card"]')).toBeNull();
  });

  describe('Show agents and cost (PAN-8034)', () => {
    afterEach(() => act(() => useHomeColumns.getState().setShown(false)));

    const requested = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    const costReads = () => requested().filter((url) => url.startsWith('/api/costs/by-issue') || url.startsWith('/api/metrics/summary'));

    function showEverySection() {
      overrideFetch({
        '/api/costs/by-issue': { issues: [{ issueId: 'PAN-3', totalCost: 4.25 }] },
        '/api/metrics/summary': { today: { totalCost: 31.5 } },
        '/api/disk-alert': { level: 'ok' },
      });
      seedMany(
        [
          makeIssue({ identifier: 'PAN-1', title: 'Question issue' }),
          makeIssue({ identifier: 'PAN-2', title: 'Ready issue', state: 'in_review' }),
          makeIssue({ identifier: 'PAN-3', title: 'Working issue' }),
          makeIssue({ identifier: 'PAN-5', title: 'Planned issue', state: 'planned' }),
          makeIssue({ identifier: 'PAN-6', title: 'Held issue' }),
        ],
        {
          'agent-pan-1': makeAgent({
            model: 'fable-5',
            pendingInputCount: 1,
            pendingInputKinds: ['askUserQuestion'],
            pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: new Date().toISOString(), questions: [{ question: 'Which one?', options: [] }] },
          }),
          'agent-pan-3': makeAgent({ id: 'agent-pan-3', issueId: 'PAN-3', runtime: 'claude-code' }),
          'agent-pan-6': makeAgent({ id: 'agent-pan-6', issueId: 'PAN-6', status: 'stopped', paused: true, pausedReason: 'operator hold' }),
        },
        {
          'PAN-2': derived('ready', { issueId: 'PAN-2', pr: OPEN_PR }),
          'PAN-3': derived('working', { issueId: 'PAN-3' }),
          'PAN-5': derived('planned', { issueId: 'PAN-5' }),
          'PAN-6': derived('working', { issueId: 'PAN-6' }),
        },
        [{ ...workPane(), id: 'pane-3', issue: 'PAN-3' }],
      );
      renderWithProviders(<HomePage />);
    }

    /** What a person reads and presses, without the cells of the columns. */
    const page = () => ({
      titles: screen.getAllByRole('link').filter((link) => / issue$/.test(link.textContent ?? '')).map((link) => link.textContent),
      sections: screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.parentElement!.textContent),
      counts: ['needs-you', 'working', 'ready'].map((id) => screen.getByTestId(`home-status-${id}`).textContent),
      buttons: [...document.querySelectorAll('section[id^="home-"] button')].map((button) => button.textContent),
    });

    it('the plain form shows no agent and no cost, and asks for none', async () => {
      showEverySection();
      await screen.findByTestId('home-setup-strip');
      expect(screen.queryByTestId('home-row-agent')).toBeNull();
      expect(screen.queryByTestId('home-status-cost')).toBeNull();
      expect(costReads()).toEqual([]);
    });

    it('adds the cells and the cost of today, and leaves rows, order, counts and buttons as they are', async () => {
      showEverySection();
      await screen.findByTestId('home-setup-strip');
      const plain = page();
      expect(plain.titles).toHaveLength(5);
      fireEvent.click(screen.getByRole('button', { name: 'Show agents and cost' }));
      expect(await screen.findByTestId('home-status-cost')).toHaveTextContent('$31.50today');
      expect(page()).toEqual(plain);

      const cells = (id: string) => screen.getAllByTestId(id).map((cell) => cell.lastChild!.textContent);
      expect(screen.getAllByTestId('home-row-agent')).toHaveLength(5);
      expect(cells('home-row-agent')).toEqual(['work · fable-5', '—', '—', 'work · claude-code', 'work']);
      await waitFor(() => expect(cells('home-row-cost')).toEqual(['—', '—', '—', '$4.25', '—']));

      fireEvent.click(screen.getByRole('button', { name: 'Hide agents and cost' }));
      expect(screen.queryByTestId('home-row-agent')).toBeNull();
      expect(screen.queryByTestId('home-status-cost')).toBeNull();
    });
  });

  describe('one project (PAN-8034)', () => {
    const PROJECTS = [{ key: 'overdeck', name: 'overdeck', path: '/o', linearTeam: 'PAN' }, { key: 'myn', name: 'mind-your-now', path: '/m', linearTeam: 'MIN' }];
    const asks = (id: string) => makeAgent({
      id: `agent-${id}`, issueId: id, pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'],
      pendingAskUserQuestion: { toolUseId: `tu-${id}`, askedAt: new Date().toISOString(), questions: [{ question: `${id} asks?`, options: [] }] },
    });
    afterEach(() => window.history.replaceState({}, '', '/'));

    function showProject(address: string, asking: string[] = ['MIN-1', 'PAN-1', 'PAN-2']) {
      window.history.replaceState({}, '', address);
      overrideFetch({ '/api/registered-projects': PROJECTS, '/api/disk-alert': { level: 'ok' }, '/api/costs/by-issue': { issues: [] } });
      const issues = ['MIN-1', 'PAN-1', 'PAN-2', 'MIN-5', 'PAN-5'].map((id) => makeIssue({ identifier: id, title: `Issue ${id}` }));
      seedMany(
        issues,
        Object.fromEntries([...asking.map(asks), ...['MIN-5', 'PAN-5'].map((id) => makeAgent({ id: `agent-${id}`, issueId: id }))].map((agent) => [agent.id, agent])),
        { 'MIN-5': derived('working', { issueId: 'MIN-5' }), 'PAN-5': derived('working', { issueId: 'PAN-5' }) },
        ['MIN-5', 'PAN-5'].map((id) => ({ ...workPane(), id: `pane-${id}`, issue: id })),
      );
      renderWithProviders(<HomePage />);
    }
    const waiting = () => screen.queryAllByTestId('home-needs-you-row').map((row) => row.getAttribute('data-needs-you-key'));
    const working = () => within(screen.getByRole('region', { name: 'Working now' })).getAllByRole('link', { name: /^Issue/ }).map((link) => link.textContent);

    it('takes the choice from the address, for every section and every count, and says what waits outside', async () => {
      showProject('/?project=myn');
      await waitFor(() => expect(waiting()).toEqual(['issue:MIN-1']));
      expect(working()).toEqual(['Issue MIN-5']);
      expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent('1need you');
      expect(screen.getByTestId('home-status-working')).toHaveTextContent('1being worked on');
      expect(screen.getByTestId('home-needs-outside')).toHaveTextContent('2 more wait outside mind-your-now.');
      expect(screen.getByRole('button', { name: /^Project shown on Home: / })).toHaveTextContent('mind-your-now');

      fireEvent.click(screen.getByRole('button', { name: 'Show all projects' }));
      expect(window.location.search).toBe('');
      expect(waiting()).toHaveLength(3);
      expect(working()).toHaveLength(2);
      expect(screen.queryByTestId('home-needs-outside')).toBeNull();
    });

    it('writes the choice of the list into the address', async () => {
      showProject('/');
      fireEvent.click(await screen.findByRole('button', { name: /^Project shown on Home: / }));
      fireEvent.click(await screen.findByTestId('project-choice-overdeck'));
      expect(`${window.location.pathname}${window.location.search}`).toBe('/?project=overdeck');
      await waitFor(() => expect(waiting()).toEqual(['issue:PAN-1', 'issue:PAN-2']));
      expect(screen.getByTestId('home-needs-outside')).toHaveTextContent('1 more waits outside overdeck.');
    });

    it('says that nothing in the project needs you, never that nothing does', async () => {
      showProject('/?project=myn', ['PAN-1']);
      expect(await screen.findByText('Nothing in mind-your-now needs you.')).toBeInTheDocument();
      expect(screen.queryByText(/Nothing needs you right now/)).toBeNull();
      expect(screen.getByTestId('home-needs-outside')).toHaveTextContent('1 more waits outside mind-your-now.');
    });

    it('treats an unknown key as a project without issues, and shows no welcome', async () => {
      showProject('/?project=gone');
      expect(await screen.findByText('Nothing in gone needs you.')).toBeInTheDocument();
      expect(screen.getByTestId('home-needs-outside')).toHaveTextContent('3 more wait outside gone.');
      expect(screen.queryByText('Things to try')).toBeNull();
      expect(screen.queryByText('Working now')).toBeNull();
    });

    it('shows no section before the projects are read', async () => {
      showProject('/?project=myn');
      expect(screen.getByRole('status')).toHaveTextContent('Reading your projects…');
      expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
      expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument();
      expect(screen.queryByText('Reading your projects…')).toBeNull();
    });

    it('offers no choice with one project', async () => {
      overrideFetch({ '/api/disk-alert': { level: 'ok' } });
      seed({ issues: [makeIssue()] });
      renderWithProviders(<HomePage />);
      await screen.findByTestId('home-setup-strip');
      expect(screen.queryByRole('button', { name: /^Project shown on Home: / })).toBeNull();
    });
  });

  it('a stuck issue outside the Needs-you selector is a Working now trouble row', () => {
    seedMany(
      [makeIssue({ title: 'Flaky test investigation' })],
      { 'agent-pan-1': makeAgent({ status: 'stuck', pendingInputKinds: [] }) },
      {},
    );
    renderWithProviders(<HomePage />);
    const row = screen.getByTestId('home-trouble-row');
    expect(within(row).getByText('Flaky test investigation')).toBeInTheDocument();
    expect(within(row).getByText(/Hit a problem/)).toBeInTheDocument();
    const keys = screen.queryAllByTestId('home-needs-you-row').map((el) => el.getAttribute('data-needs-you-key'));
    expect(keys).not.toContain('issue:PAN-1');
  });

  it('an active pause renders one paused row with one button and no working row', () => {
    seedMany(
      [makeIssue({ title: 'Held issue' })],
      { 'agent-pan-1': makeAgent({ status: 'stopped', paused: true, pausedReason: 'operator hold' }) },
      { 'PAN-1': derived('working') },
      [workPane()],
    );
    renderWithProviders(<HomePage />);
    const rows = screen.getAllByTestId('home-paused-row');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByRole('button', { name: 'Let agent continue' })).toBeInTheDocument();
    expect(screen.getAllByText('Held issue')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Watch' })).not.toBeInTheDocument();
  });

  it('a paused issue that is also stuck renders only its paused row', () => {
    seedMany(
      [makeIssue({ title: 'Held and stuck' })],
      { 'agent-pan-1': makeAgent({ status: 'stuck', paused: true, pausedReason: 'operator hold', pendingInputKinds: [] }) },
      { 'PAN-1': derived('working') },
    );
    renderWithProviders(<HomePage />);
    expect(screen.getAllByTestId('home-paused-row')).toHaveLength(1);
    expect(screen.queryByTestId('home-trouble-row')).not.toBeInTheDocument();
  });

  it('shows Get set up above the sections while Claude is not signed in', async () => {
    overrideFetch({
      '/api/prerequisites': {
        platform: 'linux',
        allRequiredFound: true,
        checks: [],
        auth: { claude: { ok: false, detail: 'Not signed in' }, gh: { installed: true, ok: true } },
        // PAN-6202: the card fails on a coding agent that is installed but signed out.
        codingAgents: CODING_AGENT_CASES.C,
      },
    });
    seed({ issues: [makeIssue()], agents: { 'agent-pan-1': makeAgent() }, derivedState: derived('working'), panes: [workPane()] });
    renderWithProviders(<HomePage />);
    await waitFor(() => expect(document.querySelector('[data-component="get-set-up-card"]')).not.toBeNull());
    const card = document.querySelector('[data-component="get-set-up-card"]')!;
    const working = document.getElementById('home-working')!;
    expect(card.compareDocumentPosition(working) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('home-setup-strip')).not.toBeInTheDocument();
  });

  it.each(['simple', 'advanced'])('shows the plain form to a browser that stored "%s" (PAN-8034)', async (mode) => {
    localStorage.setItem('overdeck:ui-mode', mode);
    try {
      overrideFetch({ '/api/disk-alert': { level: 'ok' } });
      seed({ issues: [makeIssue()], agents: { 'agent-pan-1': makeAgent() }, derivedState: derived('working'), panes: [workPane()] });
      renderWithProviders(<HomePage />);
      await screen.findByTestId('home-setup-strip');
      expect(screen.getByRole('button', { name: 'Watch' })).toBeInTheDocument();
      expect(screen.queryByTestId('home-row-agent')).toBeNull();
      expect(screen.queryByRole('button', { name: /^(Simple|Advanced)$/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Show agents and cost' })).toHaveAttribute('aria-pressed', 'false');
    } finally {
      localStorage.removeItem('overdeck:ui-mode');
    }
  });

  it('shows just-filed issues with Plan and start…, and hides old ones', () => {
    const filed = (identifier: string, title: string, ageMs: number) =>
      makeIssue({ identifier, title, status: 'Todo', state: 'todo', createdAt: new Date(Date.now() - ageMs).toISOString() });
    seed({ issues: [filed('PAN-9', 'Filed ten minutes ago', 10 * 60_000), filed('PAN-10', 'Filed last week', 7 * 24 * 3600 * 1000)] });
    renderWithProviders(<HomePage />);
    expect(screen.getByText('Just filed')).toBeInTheDocument();
    expect(screen.getByText('Filed ten minutes ago')).toBeInTheDocument();
    expect(screen.queryByText('Filed last week')).toBeNull();
    expect(screen.getByRole('button', { name: 'Plan and start…' })).toBeInTheDocument();
  });

  it('counts only holds on open issues as paused, in the status line and in Working now (PAN-5466)', () => {
    const held = (n: number, reason = 'operator hold') =>
      makeAgent({ id: `agent-pan-${n}`, issueId: `PAN-${n}`, status: 'stopped', paused: true, pausedReason: reason });
    const agents = [held(10), held(11), held(12), held(13), held(14, 'awaiting close-out (verify on main)')];
    const states = { 'PAN-10': 'working', 'PAN-11': 'merged', 'PAN-12': 'closed', 'PAN-14': 'in-review' } as const;
    seedMany(
      [makeIssue({ identifier: 'PAN-10', title: 'Held issue' })],
      Object.fromEntries(agents.map((agent) => [agent.id, agent])),
      Object.fromEntries(Object.entries(states).map(([issueId, state]) => [issueId, derived(state, { issueId })])),
    );
    renderWithProviders(<HomePage />);
    expect(screen.getByTestId('home-status-paused')).toHaveTextContent('1paused');
    expect(screen.getAllByTestId('home-paused-row')).toHaveLength(1);
  });

  it('shows all of 40 waiting items, the stuck row first, five rows in work and three to merge (PAN-8034)', async () => {
    overrideFetch({ '/api/disk-alert': { level: 'ok' } });
    const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `PAN-${from + i}`);
    const [asking, working, ready] = [ids(100, 40), ids(200, 11), ids(300, 9)];
    const agentOf = (id: string, over: Partial<AgentSnapshot> = {}) => makeAgent({ id: `agent-${id}`, issueId: id, ...over });
    const agents = [
      ...asking.map((id) => agentOf(id, {
        pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'],
        pendingAskUserQuestion: { toolUseId: `tu-${id}`, askedAt: new Date().toISOString(), questions: [{ question: `${id}?`, options: [] }] },
      })),
      ...working.map((id) => agentOf(id)),
      agentOf('PAN-250', { status: 'stuck', pendingInputKinds: [] }),
    ];
    seedMany(
      [...asking, ...working, 'PAN-250', ...ready].map((identifier) => makeIssue({ identifier, title: `Issue ${identifier}` })),
      Object.fromEntries(agents.map((agent) => [agent.id, agent])),
      Object.fromEntries([
        ...working.map((issueId) => [issueId, derived('working', { issueId })] as const),
        ...ready.map((issueId) => [issueId, derived('ready', { issueId, pr: OPEN_PR })] as const),
      ]),
      working.map((issue) => ({ ...workPane(), id: `pane-${issue}`, issue })),
    );
    renderWithProviders(<HomePage />);
    await screen.findByTestId('home-setup-strip');
    expect(screen.getAllByTestId('home-needs-you-row')).toHaveLength(40);
    const titles = (section: string) => within(document.getElementById(section)!).getAllByRole('link', { name: /^Issue/ }).map((link) => link.textContent);
    expect(titles('home-working')).toEqual(['Issue PAN-250', ...working.slice(0, 5).map((id) => `Issue ${id}`)]);
    expect(titles('home-ready')).toHaveLength(3);
    fireEvent.click(within(document.getElementById('home-ready')!).getByRole('button', { name: 'Show 6 more' }));
    expect(titles('home-ready')).toHaveLength(9);
  });

  it('says to everybody that the memory extraction fails, above the sections, with the way to Settings (PAN-8034)', () => {
    const onOpenSettings = vi.fn();
    seed({ issues: [makeIssue()], agents: { 'agent-pan-1': makeAgent() }, derivedState: derived('working'), panes: [workPane()] });
    useDashboardStore.setState({
      healthByIssueId: { 'PAN-9': { projectId: 'overdeck', issueId: 'PAN-9', status: 'failing', reason: 'extract', detail: 'HTTP 401', updatedAt: new Date().toISOString() } },
    } as never);
    renderWithProviders(<HomePage onOpenSettings={onOpenSettings} />);
    const alert = screen.getByTestId('home-memory-failure');
    expect(alert.compareDocumentPosition(document.getElementById('home-needs')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(alert).getByRole('button', { name: /^Open / }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it('shows no welcome while a project could not be read, and names it (PAN-7746)', async () => {
    overrideFetch({ '/api/registered-projects': [], '/api/disk-alert': { level: 'ok' } });
    useNeedsYouPush.setState({ gaps: { ...NO_ISSUE_STATE_GAPS, unreadable: [{ key: 'orca', name: 'orca' }] } });
    try {
      seed({ issues: [] });
      renderWithProviders(<HomePage />);
      await screen.findByTestId('home-setup-strip');
      expect(screen.queryByText('Welcome to Overdeck.')).toBeNull();
      expect(screen.queryByText('Things to try')).toBeNull();
      expect(document.getElementById('home-needs')).toContainElement(screen.getByRole('button', { name: 'orca' }));
    } finally {
      act(() => useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS }));
    }
  });

  // PAN-8132: a Windows server has the same setup as every other one.
  it.each([['the strip', true], ['the set-up card', false]])('shows %s for a Windows server', async (_name, found) => {
    overrideFetch({
      '/api/prerequisites': {
        platform: 'win32', allRequiredFound: found, checks: [{ id: 'git', name: 'git', required: true, purpose: 'p', found, version: null, install: { linux: '', mac: '', win: '' } }],
      },
    });
    seed({ issues: [makeIssue()] });
    renderWithProviders(<HomePage />);
    const card = () => document.querySelector('[data-component="get-set-up-card"]');
    await waitFor(() => expect(found ? screen.queryByTestId('home-setup-strip') : card()).not.toBeNull());
    expect(found ? card() : screen.queryByTestId('home-setup-strip')).toBeNull();
  });

  it('has the way back to the first screen until there is a project (PAN-8315)', async () => {
    const homeView = { view: 'everything', choice: { view: 'everything', at: '2026-12-31T10:00:00.000Z' }, answered: false };
    overrideFetch({ '/api/home-view': homeView, '/api/registered-projects': [], '/api/disk-alert': { level: 'ok' } });
    const { unmount } = renderWithProviders(<HomePage />);
    expect(await screen.findByRole('button', { name: 'Back to the simple view' })).toBeVisible();
    unmount();

    overrideFetch({ '/api/home-view': homeView, '/api/registered-projects': [{ key: 'shop', name: 'shop', path: '/shop' }], '/api/disk-alert': { level: 'ok' } });
    renderWithProviders(<HomePage />);
    await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    expect(screen.queryByRole('button', { name: 'Back to the simple view' })).toBeNull();
  });

  it('a fresh install with no projects welcomes the operator and offers the first project', async () => {
    overrideFetch({ '/api/registered-projects': [], '/api/disk-alert': { level: 'ok' } });
    seed({ issues: [] });
    renderWithProviders(<HomePage />);
    expect(await screen.findByText('Welcome to Overdeck.')).toBeInTheDocument();
    expect(screen.getByText('Add your first project')).toBeInTheDocument();
    expect(screen.getByText('Things to try')).toBeInTheDocument();
    expect(screen.queryByText('Needs you')).not.toBeInTheDocument();
  });
});
