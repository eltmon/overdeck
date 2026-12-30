/**
 * PAN-2908 · C-SIMPLE — simple-mode page tests.
 * Proves: sections render from real store state, one primary action per card,
 * pending input surfaces as an answerable question, simple issue page shows
 * the status card + conversation composer.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import type { AgentSnapshot } from '@overdeck/contracts';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { DialogProvider } from '../DialogProvider';
import { SimpleHomePage } from './SimpleHomePage';
import { SimpleIssuePage } from './SimpleIssuePage';
import { registerDrawerHost } from '../../lib/openIssue';
import { useDashboardStore } from '../../lib/store';
import { pickupStateAnswer } from '../../test-utils/pickupStateAnswer';
import { useUiMode } from '../../lib/simple/uiMode';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useAnswerDrafts } from '../../lib/needsYou/answerDrafts';
import { OFFLINE_ACTION_REASON, useConnectionState } from '../../lib/connectionState';
import type { BackendPane, DerivedIssueState, DerivedIssueStateName, Issue } from '../../types';
import { CODING_AGENT_CASES } from '../home/__tests__/codingAgentFixtures';

// The narrative feed (stream/poll chain) is too heavy for jsdom; the contract
// these tests prove is that the simple page MOUNTS it once an agent exists and
// hides it before then. The feed itself is covered in SimpleActivityFeed.test.
// Mutations attach the dashboard CSRF header (PAN-4670); skip the session fetch.
vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test-csrf' })),
}));

vi.mock('./SimpleActivityFeed', () => ({
  SimpleActivityFeed: (props: { agent: { id: string } | null }) => (
    <div data-testid="simple-activity-feed" data-agent-id={props.agent?.id ?? ''} />
  ),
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

describe('SimpleHomePage (C-SIMPLE)', () => {
  beforeEach(() => {
    useUiMode.setState({ mode: 'simple', simpleIssueId: null });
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
    renderWithProviders(<SimpleHomePage />);
    expect(screen.getByText('Working now')).toBeInTheDocument();
    expect(screen.getByText('Set up PostHog product analytics')).toBeInTheDocument();
    expect(screen.getByText(/task 4 of 13/)).toBeInTheDocument();
    expect(screen.getByText('Building')).toBeInTheDocument();
    expect(screen.queryByText('Writing code')).toBeNull();
  });

  it('opens the drawer over Home, not the Simple page, and the hover card goes with the click (PAN-8027)', () => {
    vi.useFakeTimers();
    const unregister = registerDrawerHost();
    try {
      seed({ issues: [makeIssue()], agents: { 'agent-pan-1': makeAgent() }, derivedState: derived('working'), panes: [workPane()] });
      renderWithProviders(<SimpleHomePage />);
      const title = screen.getByRole('button', { name: 'Set up PostHog product analytics' });
      const card = () => document.querySelector('[data-component="issue-peek"]');
      fireEvent.mouseEnter(title.parentElement!);
      act(() => { vi.advanceTimersByTime(400); });
      expect(card()).toHaveTextContent('It was started, but no agent works on it now.');

      fireEvent.click(title);
      expect(card()).toBeNull();
      expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
      expect(useUiMode.getState().simpleIssueId).toBeNull();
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
    renderWithProviders(<SimpleHomePage />);
    expect(screen.getByText('Needs you')).toBeInTheDocument();
    expect(screen.getByText(/Which PostHog project/)).toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toBeInTheDocument();
  });

  it('shows ready-to-merge with exactly one primary Merge action', () => {
    seed({
      issues: [makeIssue({ state: 'in_review' })],
      derivedState: derived('ready', { pr: OPEN_PR }),
    });
    renderWithProviders(<SimpleHomePage />);
    expect(screen.getByText('Ready to merge')).toBeInTheDocument();
    const merges = screen.getAllByRole('button', { name: 'Merge to main' });
    expect(merges).toHaveLength(1);
  });

  it('simple home renders the composer with the talk row', async () => {
    seed({ issues: [] });
    renderWithProviders(<SimpleHomePage />);
    // PAN-6032: the composer is the prompt editor's content-editable, inside the composer card.
    const input = await screen.findByTestId('home-composer-input');
    expect(input).toHaveAttribute('contenteditable', 'true');
    expect(within(screen.getByTestId('home-composer-card')).getByRole('button', { name: 'Other ways to send' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not sure yet? Talk it through first' })).toBeInTheDocument();
  });

  it('backlog issues do not clutter the home (not-started stays out)', () => {
    seed({ issues: [makeIssue({ state: 'backlog', title: 'Far-future idea' })] });
    renderWithProviders(<SimpleHomePage />);
    expect(screen.queryByText('Far-future idea')).not.toBeInTheDocument();
  });

  // PAN-5371: the shared selector does not count a plan-ready issue, so it
  // renders under Planned, not started and must not also be a Needs-you card.
  it('a planned issue shows under Planned, not started and is not a Needs-you card', () => {
    seed({
      issues: [makeIssue({ state: 'planned' })],
      derivedState: derived('planned'),
    });
    renderWithProviders(<SimpleHomePage />);
    const readyToStart = screen.getByTestId('simple-ready-to-start');
    expect(within(readyToStart).getByText('Set up PostHog product analytics')).toBeInTheDocument();
    expect(within(readyToStart).getByRole('button', { name: 'Start work' })).toBeInTheDocument();
    // The default fetch stub's /api/disk-alert response can add a stray "Disk low"
    // card, so assert on keys rather than on the absence of any needs-you card.
    const keys = screen.queryAllByTestId('simple-needs-you-card').map((el) => el.getAttribute('data-needs-you-key'));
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
    renderWithProviders(<SimpleHomePage />);
    const cards = screen.queryAllByTestId('simple-needs-you-card').filter((el) => el.getAttribute('data-needs-you-key') === 'issue:PAN-1');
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
    renderWithProviders(<SimpleHomePage />);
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

  it('a stuck issue outside the Needs-you selector is a Working now trouble row', () => {
    seedMany(
      [makeIssue({ title: 'Flaky test investigation' })],
      { 'agent-pan-1': makeAgent({ status: 'stuck', pendingInputKinds: [] }) },
      {},
    );
    renderWithProviders(<SimpleHomePage />);
    const row = screen.getByTestId('simple-trouble-row');
    expect(within(row).getByText('Flaky test investigation')).toBeInTheDocument();
    expect(within(row).getByText(/Hit a problem/)).toBeInTheDocument();
    const keys = screen.queryAllByTestId('simple-needs-you-card').map((el) => el.getAttribute('data-needs-you-key'));
    expect(keys).not.toContain('issue:PAN-1');
  });

  it('an active pause renders one paused row with Resume and no working row', () => {
    seedMany(
      [makeIssue({ title: 'Held issue' })],
      { 'agent-pan-1': makeAgent({ status: 'stopped', paused: true, pausedReason: 'operator hold' }) },
      { 'PAN-1': derived('working') },
      [workPane()],
    );
    renderWithProviders(<SimpleHomePage />);
    const rows = screen.getAllByTestId('simple-paused-row');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByRole('button', { name: 'Resume' })).toBeInTheDocument();
    expect(screen.getAllByText('Held issue')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Watch' })).not.toBeInTheDocument();
  });

  it('a paused issue that is also stuck renders only its paused row', () => {
    seedMany(
      [makeIssue({ title: 'Held and stuck' })],
      { 'agent-pan-1': makeAgent({ status: 'stuck', paused: true, pausedReason: 'operator hold', pendingInputKinds: [] }) },
      { 'PAN-1': derived('working') },
    );
    renderWithProviders(<SimpleHomePage />);
    expect(screen.getAllByTestId('simple-paused-row')).toHaveLength(1);
    expect(screen.queryByTestId('simple-trouble-row')).not.toBeInTheDocument();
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
    renderWithProviders(<SimpleHomePage />);
    await waitFor(() => expect(document.querySelector('[data-component="get-set-up-card"]')).not.toBeNull());
    const card = document.querySelector('[data-component="get-set-up-card"]')!;
    const working = document.getElementById('home-working')!;
    expect(card.compareDocumentPosition(working) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('home-setup-strip')).not.toBeInTheDocument();
  });

  it('a fresh install with no projects welcomes the operator and offers the first project', async () => {
    overrideFetch({ '/api/registered-projects': [], '/api/disk-alert': { level: 'ok' } });
    seed({ issues: [] });
    renderWithProviders(<SimpleHomePage />);
    expect(await screen.findByText('Welcome to Overdeck.')).toBeInTheDocument();
    expect(screen.getByText('Add your first project')).toBeInTheDocument();
    expect(screen.getByText('Things to try')).toBeInTheDocument();
    expect(screen.queryByText('Needs you')).not.toBeInTheDocument();
  });
});

describe('SimpleIssuePage (C-SIMPLE)', () => {
  beforeEach(() => {
    useUiMode.setState({ mode: 'simple', simpleIssueId: 'PAN-1' });
    useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set() });
    useAnswerDrafts.setState({ questions: {}, plans: {} });
    useConnectionState.setState({ serverReachable: true, streamLive: true, liveSnapshot: true, hasSnapshot: true, restarting: false, sessionAuthFailed: false });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  });

  it('renders the status card, steps, and the steering composer', () => {
    seed({
      issues: [makeIssue()],
      agents: { 'agent-pan-1': makeAgent() },
      derivedState: derived('working', { agentLive: true }),
      panes: [workPane()],
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    expect(screen.getByRole('group', { name: 'Building' })).toBeInTheDocument();
    expect(screen.getByTestId('simple-activity-feed')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Say something to the agent/)).toBeInTheDocument();
  });

  it('renders the narrative feed once an agent exists, with one composer', () => {
    seed({
      issues: [makeIssue()],
      agents: { 'agent-pan-1': makeAgent() },
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    const feed = screen.getByTestId('simple-activity-feed');
    expect(feed).toHaveAttribute('data-agent-id', 'agent-pan-1');
    // …and there is still exactly ONE way to talk to it (the simple composer).
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
  });

  it('shows the empty state instead of the feed before work starts', () => {
    seed({ issues: [makeIssue()] });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    expect(screen.queryByTestId('simple-activity-feed')).not.toBeInTheDocument();
    expect(screen.getByText(/Nothing to show yet/)).toBeInTheDocument();
  });

  it('question card: quotes the pending question with options and answers inline', async () => {
    const fetchMock = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    seed({
      issues: [makeIssue()],
      agents: {
        'agent-pan-1': makeAgent({
          pendingInputCount: 1,
          pendingInputKinds: ['askUserQuestion'],
          pendingAskUserQuestion: {
            toolUseId: 'tu-1',
            askedAt: new Date().toISOString(),
            questions: [{
              question: 'Keep a compatibility view for one release?',
              options: [
                { label: 'Keep the view', description: 'Old apps keep working.' },
                { label: 'Require the update' },
              ],
            }],
          },
        }),
      },
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    // The question itself is the hero — not a generic "needs one decision".
    expect(screen.getByText(/Keep a compatibility view/)).toBeInTheDocument();
    expect(screen.getByText('Old apps keep working.')).toBeInTheDocument();
    // The below-feed composer is replaced by the in-card answer path.
    expect(screen.queryByPlaceholderText(/Type your answer/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Keep the view'));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/agents/agent-pan-1/answer-question',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ answers: ['Keep the view'], toolUseId: 'tu-1' }) }),
      );
    });
    // An answered question leaves the page at once.
    expect(screen.queryByTestId('question-card')).not.toBeInTheDocument();
  });

  it('several questions of one agent are answered on the same card', () => {
    seed({
      issues: [makeIssue()],
      agents: {
        'agent-pan-1': makeAgent({
          pendingInputCount: 2,
          pendingInputKinds: ['askUserQuestion'],
          pendingAskUserQuestion: {
            toolUseId: 'tu-1',
            askedAt: new Date().toISOString(),
            questions: [
              { question: 'First?', options: [] },
              { question: 'Second?', options: [] },
            ],
          },
        }),
      },
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    expect(screen.getByText('First?')).toBeInTheDocument();
    expect(screen.getByText('Second?')).toBeInTheDocument();
    expect(screen.getAllByRole('textbox', { name: 'Your answer' })).toHaveLength(1);
  });

  it('a question with no written-out choices shows the terminal tail so the decision is visible', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/output')) {
        return Response.json({ output: 'Do you want to proceed with the migration?\n❯ 1. Yes\n  2. No\n\n' });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    seed({
      issues: [makeIssue()],
      agents: {
        // A pane-detected question: pending input with no structured payload.
        'agent-pan-1': makeAgent({ pendingInputCount: 1, pendingInputKinds: ['paneQuestion'] }),
      },
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    // The actual decision, straight from the agent's screen, and no text box that would type into its menu.
    expect(await screen.findByText(/Do you want to proceed with the migration/)).toBeInTheDocument();
    expect(screen.getByText(/showing on its screen/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-pan-1/output?lines=40');
    expect(screen.getByRole('button', { name: 'Open the terminal' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('a quoted question never fetches the terminal tail', () => {
    const fetchMock = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    seed({
      issues: [makeIssue()],
      agents: {
        'agent-pan-1': makeAgent({
          pendingInputCount: 1,
          pendingInputKinds: ['askUserQuestion'],
          pendingAskUserQuestion: {
            toolUseId: 'tu-1',
            askedAt: new Date().toISOString(),
            questions: [{ question: 'Which color should the button be?', options: [] }],
          },
        }),
      },
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    expect(screen.getByText(/Which color should the button be/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/output'));
  });

  it('a working agent with no question fetches no terminal tail', () => {
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    seed({ issues: [makeIssue()], agents: { 'agent-pan-1': makeAgent() } });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/output'));
  });

  it('Get help routes to a new tracker issue pointing back at this task', () => {
    seed({
      issues: [makeIssue({ url: 'https://github.com/eltmon/overdeck/issues/42' })],
      agents: { 'agent-pan-1': makeAgent() },
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    const link = screen.getByRole('link', { name: 'Get help' });
    expect(link).toHaveAttribute(
      'href',
      `https://github.com/eltmon/overdeck/issues/new?title=${encodeURIComponent('[HELP] PAN-1: Set up PostHog product analytics')}`,
    );
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('ready state offers Merge to main as the one primary action', () => {
    seed({
      issues: [makeIssue({ state: 'in_review' })],
      derivedState: derived('ready', { pr: OPEN_PR }),
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    expect(screen.getByRole('button', { name: 'Merge to main' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Stop|Wipe|Reset/i })).not.toBeInTheDocument();
  });

  it('Merge to main asks first and sends one request after the confirmation (PAN-8025)', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    const merges = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/api/issues/PAN-1/merge');
    seed({ issues: [makeIssue({ state: 'in_review' })], derivedState: derived('ready', { pr: OPEN_PR }) });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge to main' }));
    const question = await screen.findByRole('alertdialog', { name: 'Merge PAN-1 to main?' });
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(merges()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Merge to main' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Merge to main' }));
    await waitFor(() => expect(merges()).toHaveLength(1));
  });

  /**
   * PAN-3917: there is no stuck flag to clear. A stuck attention signal or a
   * failed agent both route "Get it unstuck" to the one surviving door —
   * agent recover.
   */
  it('stuck: Get it unstuck recovers the agent', async () => {
    const fetchMock = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    seed({
      issues: [makeIssue()],
      agents: { 'agent-pan-1': makeAgent() },
      derivedState: derived('working', { attention: 'stuck' }),
      panes: [workPane()],
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Get it unstuck' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-pan-1/recover', expect.objectContaining({ method: 'POST' }));
    });
    expect(fetchMock).not.toHaveBeenCalledWith('/api/workspaces/PAN-1/unstick', expect.anything());
  });

  // PAN-6014: an agent parked on a Claude Code permission prompt is answered in its terminal.
  it("permission prompt: sends the operator to the agent's session terminal", () => {
    window.history.replaceState(null, '', '/issues/PAN-1');
    seed({
      issues: [makeIssue()],
      agents: { 'agent-pan-1': makeAgent({ hasPendingQuestion: true, pendingQuestionReason: 'tool_permission' }) },
      derivedState: derived('working'),
      panes: [workPane()],
    });
    renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
    expect(screen.getByTestId('question-card')).toHaveTextContent('Read it and answer it in the terminal.');
    fireEvent.click(screen.getByRole('button', { name: 'Open the terminal' }));
    expect(window.location.pathname + window.location.search).toBe('/issues/PAN-1?tab=terminal&agent=agent-pan-1');
  });

  /**
   * §3.9 one-button gate: across EVERY user-facing display variant the status
   * card never renders more than one primary action (inline snapshot pins the
   * mapping; a second primary is the bug this exists to catch).
   */
  it('one-button rule: at most one primary action across all 7 display variants', () => {
    const CASES: Record<string, { agents?: Record<string, AgentSnapshot>; derivedState?: DerivedIssueState; panes?: BackendPane[]; issue?: Partial<Issue> }> = {
      'not-started': { issue: { state: 'todo' } },
      'working': { agents: { 'agent-pan-1': makeAgent() }, derivedState: derived('working'), panes: [workPane()] },
      'needs-you / question': {
        agents: {
          'agent-pan-1': makeAgent({
            pendingInputCount: 1,
            pendingInputKinds: ['askUserQuestion'],
            pendingAskUserQuestion: {
              toolUseId: 'tu-1',
              askedAt: new Date().toISOString(),
              questions: [{ question: 'Which project?', options: [] }],
            },
          }),
        },
      },
      'needs-you / stuck': { agents: { 'agent-pan-1': makeAgent() }, derivedState: derived('working', { attention: 'stuck' }), panes: [workPane()] },
      'needs-you / problems': {
        agents: { 'agent-pan-1': makeAgent() },
        derivedState: derived('changes-requested', { pr: { ...OPEN_PR, reviewState: 'changes-requested', checks: 'red' } }),
      },
      'ready': { derivedState: derived('ready', { pr: OPEN_PR }) },
      'done': { derivedState: derived('merged', { pr: OPEN_PR }) },
    };
    const labels: Record<string, string | null> = {};
    for (const [name, fixture] of Object.entries(CASES)) {
      cleanup();
      const needsReviewState = name === 'ready' || name === 'done' || name === 'needs-you / problems';
      seed({
        issues: [makeIssue(fixture.issue ?? (needsReviewState ? { state: 'in_review' } : {}))],
        agents: fixture.agents ?? {},
        ...(fixture.derivedState ? { derivedState: fixture.derivedState } : {}),
        panes: fixture.panes ?? [],
      });
      const { container } = renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      const primaries = container.querySelectorAll('[data-slot="primary-action"]');
      expect(primaries.length, `${name} rendered ${primaries.length} primary actions`).toBeLessThanOrEqual(1);
      labels[name] = primaries[0]?.textContent ?? null;
      // Destructive controls are unreachable in every state.
      expect(screen.queryByRole('button', { name: /Stop|Wipe|Reset|Destroy/i })).not.toBeInTheDocument();
    }
    expect(labels).toMatchInlineSnapshot(`
      {
        "done": "See what changed",
        "needs-you / problems": "Tell the agent to fix them",
        "needs-you / question": null,
        "needs-you / stuck": "Get it unstuck",
        "not-started": "Plan and start…",
        "ready": "Merge to main",
        "working": null,
      }
    `);
  });

  /** PAN-7978: the state × control table of docs/ISSUE-VIEW.md. */
  describe('state × control', () => {
    const at = '2026-12-29T12:00:00.000Z';
    const lit = () => screen.getAllByRole('listitem').find((step) => step.getAttribute('aria-current') === 'step')?.textContent ?? null;
    const box = () => screen.queryByRole('textbox');
    const primary = (container: HTMLElement) => [...container.querySelectorAll('[data-slot="primary-action"]')].map((button) => button.textContent);
    const agents = (over: Partial<AgentSnapshot> = {}) => ({ 'agent-pan-1': makeAgent(over) });
    const planPane = { ...workPane(), id: 'pane-plan', role: 'plan' as const };
    const planner = { 'planning-pan-1': makeAgent({ id: 'planning-pan-1', role: 'plan' }) };
    const stopped = agents({ status: 'stopped' });
    const asked = { toolUseId: 'tu-1', askedAt: at, questions: [{ question: 'Which project?', options: [] }] };
    type Row = [string, Parameters<typeof seed>[0] & { issue?: Partial<Issue> }, { title: string; button: string | null; step: string | null; box: boolean }];

    it.each<Row>([
      ['not started', { issue: { state: 'todo' }, derivedState: derived('backlog') }, { title: 'Not started', button: 'Plan and start…', step: null, box: false }],
      ['preparing', { issue: { state: 'todo' }, derivedState: derived('backlog', { start: { phase: 'preparing', step: 'plan', at } }) }, { title: 'Getting ready', button: null, step: 'Started', box: false }],
      ['failed', { issue: { state: 'todo' }, derivedState: derived('planned', { start: { phase: 'failed', step: 'work', at, reason: 'boom' } }) }, { title: 'The start failed', button: 'Start again', step: null, box: false }],
      ['planning', { agents: planner, panes: [planPane], derivedState: derived('working', { plan: 'planning' }) }, { title: 'Planning', button: null, step: 'Started', box: true }],
      ['plan ready', { issue: { hasPlan: true }, derivedState: derived('planned') }, { title: 'Planned, not started', button: 'Start work', step: 'Startedwaiting on you', box: false }],
      ['plan ready with its planner', { issue: { hasPlan: true }, agents: { 'planning-pan-1': makeAgent({ id: 'planning-pan-1', role: 'plan', status: 'stopped' }) }, derivedState: derived('planned') }, { title: 'Planned, not started', button: 'Start work', step: 'Startedwaiting on you', box: true }],
      ['working', { agents: agents(), panes: [workPane()], derivedState: derived('working') }, { title: 'Building', button: null, step: 'Writing code', box: true }],
      ['paused', { agents: stopped, derivedState: derived('working') }, { title: 'Building', button: null, step: 'Writing code', box: true }],
      ['question', { agents: agents({ pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: asked }), panes: [workPane()], derivedState: derived('working') }, { title: 'Which project?', button: null, step: 'Writing codewaiting on you', box: true }],
      ['permission', { agents: agents({ hasPendingQuestion: true, pendingQuestionReason: 'tool_permission', pendingInputCount: 1, pendingInputKinds: ['permissionRequest'] }), panes: [workPane()], derivedState: derived('working') }, { title: 'Permission pending', button: null, step: 'Writing codewaiting on you', box: false }],
      ['stuck', { agents: agents(), panes: [workPane()], derivedState: derived('working', { attention: 'stuck' }) }, { title: 'Building', button: 'Get it unstuck', step: 'Writing codewaiting on you', box: true }],
      ['stuck without an agent', { derivedState: derived('working', { attention: 'stuck' }) }, { title: 'Building', button: null, step: 'Writing codewaiting on you', box: false }],
      ['checking', { agents: stopped, derivedState: derived('in-review') }, { title: 'In review', button: null, step: 'Checking', box: true }],
      ['changes requested', { agents: stopped, derivedState: derived('changes-requested') }, { title: 'Changes requested', button: 'Tell the agent to fix them', step: 'Checkingwaiting on you', box: true }],
      ['changes requested without an agent', { derivedState: derived('changes-requested') }, { title: 'Changes requested', button: null, step: 'Checkingwaiting on you', box: false }],
      ['ready', { agents: stopped, derivedState: derived('ready', { pr: OPEN_PR }) }, { title: 'Approved, waits for the merge', button: 'Merge to main', step: 'Ready', box: true }],
      ['merged', { agents: stopped, derivedState: derived('merged', { pr: OPEN_PR }) }, { title: 'Merged', button: 'See what changed', step: null, box: false }],
      ['closed without a PR', { agents: stopped, derivedState: derived('closed') }, { title: 'Closed', button: null, step: null, box: false }],
      ['canceled', { issue: { state: 'canceled' as never }, agents: stopped, derivedState: derived('closed') }, { title: 'Closed', button: null, step: null, box: false }],
      ['parked', { issue: { state: 'todo' }, derivedState: derived('parked') }, { title: 'Parked', button: 'Plan and start…', step: null, box: false }],
      ['parked with a plan', { issue: { state: 'todo', hasPlan: true }, derivedState: derived('parked') }, { title: 'Parked', button: 'Start anyway', step: null, box: false }],
      ['vetoed', { issue: { state: 'todo', labels: ['vetoed'] }, derivedState: derived('backlog') }, { title: 'Not started', button: null, step: null, box: false }],
      ['epic', { issue: { state: 'todo', labels: ['epic'] }, derivedState: derived('backlog') }, { title: 'Not started', button: null, step: null, box: false }],
    ])('%s', (_name, { issue, ...input }, expected) => {
      seed({ ...input, issues: [makeIssue(issue)] });
      const { container } = renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      expect(screen.getAllByText(expected.title).some((element) => !element.closest('[role="list"]'))).toBe(true);
      expect(primary(container)).toEqual(expected.button ? [expected.button] : []);
      expect(lit()).toBe(expected.step);
      if (expected.box) expect(box()).toBeInTheDocument();
      else expect(box()).toBeNull();
    });

    it('goes from getting ready to the failure with its reason, the next step and the report', () => {
      seed({ issues: [makeIssue({ state: 'todo' })], derivedState: derived('backlog', { start: { phase: 'preparing', step: 'work', at } }) });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      expect(screen.getByText('Getting ready')).toBeInTheDocument();
      act(() => useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': derived('backlog', { start: { phase: 'failed', step: 'work', at, reason: 'Workspace creation failed: git' } }) } } as never));
      expect(screen.getByText('The start failed')).toBeInTheDocument();
      expect(screen.getByText('Overdeck could not prepare the code.')).toBeInTheDocument();
      expect(screen.getByText("Start again. If it fails again, read the report on the issue's page.")).toBeInTheDocument();
      const report = screen.getByText('Workspace creation failed: git');
      expect(report.closest('details')).not.toHaveAttribute('open');
    });

    it('a start of this tab shows at once, and its refusal too', async () => {
      let refuse: (response: Response) => void = () => {};
      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (init?.method === 'POST'
        ? new Promise<Response>((resolve) => { refuse = resolve; })
        : Promise.resolve(url.startsWith('/api/backlog/issue-state') ? pickupStateAnswer() : Response.json({})))));
      seed({ issues: [makeIssue({ hasPlan: true })], derivedState: derived('planned') });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      fireEvent.click(screen.getByRole('button', { name: 'Start work' }));
      expect(await screen.findByText('Getting ready')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Start/ })).toBeNull();
      await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/agents', expect.anything()));
      await act(async () => { refuse(Response.json({ error: 'Codex authentication expired' }, { status: 422 })); });
      expect(await screen.findByText('The coding agent is not signed in.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
    });

    it('a parked issue keeps the reason why nothing starts it (PAN-8028)', () => {
      seed({ issues: [makeIssue({ state: 'todo' })], derivedState: derived('parked') });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      const card = screen.getByRole('group', { name: 'Parked' });
      expect(card).toHaveTextContent('This was set aside on purpose, so nothing starts it by itself.');
      expect(within(card).getByRole('button', { name: 'Plan and start…' })).toBeEnabled();
    });

    const stubPickup = (over: { constraint?: unknown; vetoed?: boolean }) => vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).startsWith('/api/backlog/issue-state') ? Response.json({
        issueId: 'PAN-1', gate: 'auto', planning: null, inSequence: true, constraint: over.constraint ?? null,
        state: { ready: true, planned: false, parked: false, vetoed: over.vetoed ?? false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: over.vetoed ? 'vetoed' : 'auto' },
      }) : Response.json({}))));

    it('says that it was decided against, also when only the sequence says so', async () => {
      stubPickup({ vetoed: true });
      seed({ issues: [makeIssue({ state: 'todo' })], derivedState: derived('backlog') });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      expect(await screen.findByText('It was decided not to build this. You can change that in Advanced.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /start/i })).toBeNull();
    });

    it('names the tasks that block it, and opens them', async () => {
      stubPickup({ constraint: { kind: 'blocked-by', blockers: ['PAN-7', 'PAN-8'] } });
      seed({ issues: [makeIssue({ state: 'todo' })], derivedState: derived('backlog') });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      fireEvent.click(await screen.findByRole('button', { name: 'PAN-7' }));
      expect(screen.queryByRole('button', { name: /start/i })).toBeNull();
      expect(useUiMode.getState().simpleIssueId).toBe('PAN-7');
      expect(window.location.pathname).toBe('/issues/PAN-7');
    });

    it('keeps the focus on the page when Start goes away', async () => {
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => (init?.method === 'POST' ? new Promise<Response>(() => {}) : Promise.resolve(Response.json({})))));
      seed({ issues: [makeIssue({ hasPlan: true })], derivedState: derived('planned') });
      const { container } = renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      const start = screen.getByRole('button', { name: 'Start work' });
      start.focus();
      fireEvent.click(start);
      await screen.findByText('Getting ready');
      expect(document.activeElement).not.toBe(document.body);
      expect(container.contains(document.activeElement)).toBe(true);
    });

    it('offers no help link when there is no place to ask', () => {
      seed({ issues: [makeIssue({ url: '' })], derivedState: derived('working') });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      expect(screen.queryByText('Get help')).toBeNull();
      expect(screen.queryByText(/Something look wrong/)).toBeNull();
    });

    it('says which mode is on', () => {
      seed({ issues: [makeIssue()], derivedState: derived('working') });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      expect(screen.getByRole('button', { name: 'Simple' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('says that a message wakes a stopped agent', () => {
      seed({ issues: [makeIssue()], agents: stopped, derivedState: derived('working') });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      expect(screen.getByText('It is not running right now. A message wakes it up.')).toBeInTheDocument();
    });

    it('without a live snapshot it does not claim that the task is missing', () => {
      useConnectionState.setState({ liveSnapshot: false });
      seed({ issues: [] });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      expect(screen.getByText('Loading…')).toBeInTheDocument();
      act(() => useConnectionState.setState({ serverReachable: false }));
      expect(screen.getByText('Overdeck does not answer')).toBeInTheDocument();
      act(() => useConnectionState.setState({ serverReachable: true, liveSnapshot: true }));
      expect(screen.getByText("Can't find that task")).toBeInTheDocument();
      expect(screen.queryByRole('list')).toBeNull();
      expect(screen.getByRole('button', { name: 'Advanced' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Back to My work' }));
      expect(useUiMode.getState().simpleIssueId).toBeNull();
    });

    it('a question closed without an answer comes back with Answer', () => {
      useAskUserQuestionUiStore.setState({ dismissedSubjectIds: new Set(['agent-pan-1']) });
      seed({ issues: [makeIssue()], agents: agents({ pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: asked }), panes: [workPane()], derivedState: derived('working') });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      expect(screen.queryByTestId('question-card')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Answer' }));
      expect(useAskUserQuestionUiStore.getState().reopenId).toBe('agent-pan-1');
      useAskUserQuestionUiStore.setState({ dismissedSubjectIds: new Set() });
    });

    it('an unreachable server disables every write, says why and keeps the text', () => {
      seed({ issues: [makeIssue()], agents: agents(), derivedState: derived('working', { attention: 'stuck' }), panes: [workPane()] });
      renderWithProviders(<SimpleIssuePage issueId="PAN-1" />);
      fireEvent.change(box()!, { target: { value: 'use the blue one' } });
      act(() => useConnectionState.setState({ serverReachable: false }));
      expect(screen.getByRole('button', { name: 'Get it unstuck' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
      expect(box()).toBeDisabled();
      expect(box()).toHaveValue('use the blue one');
      expect(screen.getAllByText(OFFLINE_ACTION_REASON).length).toBeGreaterThan(0);
    });
  });
});
