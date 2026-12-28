/**
 * PAN-5292 WI-E11 (FR-E9) — the top bar and the Home page show the same
 * Needs-you and agents-working counts, because both read the shared selectors.
 *
 * Nothing here mocks a selector. The store, the Flywheel status, the
 * conversations list and the registered projects are seeded once; the expected
 * totals are computed by the pure builders over that same fixture, never typed in.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSnapshot, FeedRow, FlywheelLastTick } from '@overdeck/contracts';
import { countNeedsYou, INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';

import { selectPendingInputSubjects, useDashboardStore } from '../../lib/store';
import { seedDashboardStore } from '../../test-utils/renderCounter';
import { buildNeedsYouItems } from '../../lib/selectors/needsYou';
import { buildAgentsWorking } from '../../lib/selectors/agentsWorking';
import { buildProjectResolver } from '../../lib/selectors/projectOf';
import type { Decision } from '../../lib/useDecisions';
import { needsYouRows } from '../../components/flywheel/needsYouRows';
import { flywheelStatus } from '../../components/flywheel/__tests__/fixtures';
import { NeedsYouIndicator } from '../../components/flywheel/NeedsYouIndicator';
import { NeedsYouStrip } from '../../components/KanbanBoard/NeedsYouStrip';
import { HomePage } from '../../pages/HomePage';
import { ActivityFeed } from '../../components/activityFeed/ActivityFeed';
import { AgentsMenu } from '../topbar/AgentsMenu';
import { SimpleHomePage } from '../../components/simple/SimpleHomePage';
import { DialogProvider } from '../../components/DialogProvider';
import { beginFirstAnswers, NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../../lib/needsYouPush';
import { useUiMode } from '../../lib/simple/uiMode';
import type { Issue } from '../../types';

vi.mock('../../components/home/HomeComposer', () => ({ HomeComposer: () => null }));
vi.mock('../../components/home/GetSetUpCard', () => ({
  GetSetUpCard: () => null,
  useGetSetUpReport: () => ({ report: undefined, valid: false, requiredFailing: false, dockerMissing: false, recheck: async () => {}, isRefreshing: false }),
}));

const NOW = '2026-11-14T12:00:00.000Z';

/** PAN-7283: Activity rows that need a person: a start that failed, a review that reached nobody, a condition of the machine. */
const issueFeedRow = (issueId: string, extra: object) => ({
  kind: 'issue', key: `issue:${issueId}`, issueId, projectKey: 'overdeck', title: null, at: '2026-11-14T11:40:00.000Z',
  trail: [], needsYou: true, prNumber: null, retry: null, link: null, ...extra,
}) as unknown as FeedRow;
const FEED_ROWS: Record<string, FeedRow> = Object.fromEntries([
  issueFeedRow('PAN-21', { stage: 'could-not-start', summary: 'The work agent could not start.', retry: 'agent-start' }),
  issueFeedRow('PAN-22', { stage: 'needs-you', summary: 'The review reached no agent.', alertId: 'feedback-undelivered:PAN-22', link: '/conv/helper' }),
  { kind: 'entry', key: 'entry:governor', family: 'memory', source: 'governor', level: 'error', message: 'Only 1 GB is free.', details: null, at: '2026-11-14T11:41:00.000Z', since: '2026-11-14T11:41:00.000Z', needsYou: true, link: null } as FeedRow,
  issueFeedRow('PAN-23', { stage: 'working', summary: 'The work agent started.', needsYou: false }),
].map((row) => [row.key, row]));

function agent(overrides: Partial<AgentSnapshot> & Pick<AgentSnapshot, 'id'>): AgentSnapshot {
  return {
    runtime: 'claude-code',
    model: 'claude-opus-5-5',
    status: 'running',
    startedAt: '2026-11-14T11:00:00.000Z',
    lastActivity: '2026-11-14T11:50:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  } as AgentSnapshot;
}

const AGENTS: Record<string, AgentSnapshot> = {
  // Running, with a pending AskUserQuestion: a pending-input item on PAN-1.
  'agent-pan-1': agent({
    id: 'agent-pan-1',
    issueId: 'PAN-1',
    role: 'work',
    pendingInputKinds: ['askUserQuestion'],
    pendingAskUserQuestion: {
      toolUseId: 'toolu_pan_1',
      askedAt: '2026-11-14T11:55:00.000Z',
      questions: [{ question: 'Which schema should the export use?', options: [{ label: 'v1' }, { label: 'v2' }] }],
    },
  }),
  'planning-pan-3': agent({ id: 'planning-pan-3', issueId: 'PAN-3', role: 'plan' }),
  // The same tmux session as the working conversation "fixture": counted once.
  'conv-fixture': agent({ id: 'conv-fixture' }),
  'agent-pan-4': agent({ id: 'agent-pan-4', issueId: 'PAN-4', role: 'work', status: 'stopped' }),
};

const DERIVED = {
  // Folds into PAN-1's pending-input item.
  'PAN-1': { issueId: 'PAN-1', state: 'working' as const, attention: 'needs-you' as const },
  'PAN-2': { issueId: 'PAN-2', state: 'working' as const, attention: 'needs-you' as const },
};

const CONVERSATIONS = [
  {
    id: 1,
    name: 'fixture',
    tmuxSession: 'conv-fixture',
    status: 'active',
    cwd: '/repos/overdeck',
    issueId: null,
    title: 'Fixture conversation',
    createdAt: '2026-11-14T11:30:00.000Z',
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: true,
    isWorking: true,
  },
];

const PROJECTS = [{ key: 'overdeck', name: 'Overdeck', path: '/repos/overdeck', linearTeam: 'PAN' }];

const base = flywheelStatus();
const LAST_TICK: FlywheelLastTick = {
  ...base.lastTick!,
  needsYou: 'PAN-2 needs a scope decision; decide the release window',
  // One row naming PAN-2 (replaces its placeholder issue item) and one with no issue id.
  needsYouItems: [{ text: 'PAN-2 needs a scope decision' }, { text: 'decide the release window' }],
} as FlywheelLastTick;

const ROUTES: Record<string, unknown> = {
  '/api/flywheel/status': { ...base, lastTick: LAST_TICK },
  '/api/conversations': CONVERSATIONS,
  '/api/registered-projects': PROJECTS,
  '/api/conversations/pending-input': [],
  '/api/agent-requests': { requests: [] },
  '/api/fleet/needs-you': { machines: [], unreachable: [] },
  '/api/registry/features': { entries: [] },
  '/api/metrics/summary': { today: { totalCost: 0 } },
  '/api/issues/resource-allocated?scan=1&kept=1': [],
};

describe('top bar and Home counts agree (PAN-5292 FR-E9)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      return url in ROUTES ? Response.json(ROUTES[url]) : new Response('not found', { status: 404 });
    }));
    seedDashboardStore({
      ...INITIAL_READ_MODEL_STATE,
      agentsById: AGENTS,
      derivedIssueStateByIssueId: DERIVED,
      activityFeedByKey: FEED_ROWS,
    } as Parameters<typeof seedDashboardStore>[0]);
  });

  afterEach(() => {
    cleanup(); // First: a mounted page answers the store's reset with a request.
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows the same Needs-you and agents-working numbers in the top bar and on Home', async () => {
    const state = useDashboardStore.getState();
    const subjects = selectPendingInputSubjects(state);
    const projectOf = buildProjectResolver(PROJECTS, CONVERSATIONS);
    // The decision rows useDecisions builds from the same agent subjects; buildNeedsYouItems folds them into (a).
    const decisions = subjects.map((s) => ({ id: s.agentId, source: s.source, label: s.agentId, kinds: s.kinds })) as unknown as Decision[];
    const expectedNeedsYou = buildNeedsYouItems({
      subjects,
      resolution: {
        answeredToolUseIds: new Set(),
        dismissedSubjectIds: new Set(),
        resolvedPlanToolUseIds: new Set(),
        dismissedPlanSubjectIds: new Set(),
      },
      derived: state.derivedIssueStateByIssueId,
      flywheelRows: needsYouRows(LAST_TICK),
      decisions,
      issueTitles: new Map(),
      projectOf,
      feedRows: Object.values(FEED_ROWS),
    });
    const expectedWorking = buildAgentsWorking(Object.values(AGENTS), CONVERSATIONS, projectOf);

    // The fixture covers every source: a pending-input item and a Flywheel item naming PAN-2.
    expect(new Set(expectedNeedsYou.map((item) => item.kind))).toEqual(new Set(['pending-input', 'flywheel', 'issue', 'system']));
    expect(expectedNeedsYou.map((i) => i.key)).toContain('flywheel:pan-2 needs a scope decision');
    expect(expectedNeedsYou.map((i) => i.key)).not.toContain('issue:PAN-2');
    expect(expectedNeedsYou.length).toBeGreaterThanOrEqual(3);
    // Two running agents plus the conv-fixture session, counted once as the conversation.
    expect(expectedWorking.count).toBeGreaterThanOrEqual(2);
    expect(expectedWorking.rows.filter((row) => row.id === 'fixture' || row.id === 'conv-fixture')).toHaveLength(1);

    const N = countNeedsYou(expectedNeedsYou);
    const M = expectedWorking.count;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <NeedsYouIndicator />
          <AgentsMenu />
          <HomePage />
        </DialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent(`Needs you · ${N}`));
    await waitFor(() => expect(screen.getByTestId('agents-menu-trigger')).toHaveTextContent(`${M} agents working`));
    // PAN-6033: Home's status line replaced the tiles.
    expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent(new RegExp(`^${N}need you$`));
    expect(screen.getByTestId('home-status-working')).toHaveTextContent(new RegExp(`^${M}agents working$`));
  });
});

// PAN-5371 — Simple Home's status line and Needs-you cards must agree with the
// top bar, using the SAME shared selector, and the displaced Simple reasons
// (start-work, stuck, problems) must render outside the count.
function issueRow(identifier: string, title: string): Issue {
  return {
    id: identifier,
    identifier,
    title,
    status: 'In Progress',
    state: 'in_progress',
    labels: [],
    priority: 2,
    url: `https://github.com/eltmon/overdeck/issues/${identifier.split('-')[1]}`,
  } as Issue;
}

const ISSUES_5371: Issue[] = [
  issueRow('PAN-11', 'Export pipeline needs a schema'),
  issueRow('PAN-12', 'Dashboard flakiness investigation'),
  issueRow('PAN-13', 'Write onboarding docs'),
  issueRow('PAN-14', 'Flaky E2E test investigation'),
  issueRow('PAN-15', 'Review findings on the ingest job'),
];

const AGENTS_5371: Record<string, AgentSnapshot> = {
  'agent-pan-11': agent({
    id: 'agent-pan-11',
    issueId: 'PAN-11',
    role: 'work',
    pendingInputKinds: ['askUserQuestion'],
    pendingAskUserQuestion: {
      toolUseId: 'toolu_pan_11',
      askedAt: '2026-11-14T11:55:00.000Z',
      questions: [{ question: 'Which export format should PAN-11 use?', options: [] }],
    },
  }),
  'agent-pan-14': agent({ id: 'agent-pan-14', issueId: 'PAN-14', role: 'work', status: 'stuck', pendingInputKinds: [] }),
};

const DERIVED_5371 = {
  'PAN-12': { issueId: 'PAN-12', state: 'working' as const, attention: 'needs-you' as const },
  'PAN-13': { issueId: 'PAN-13', state: 'planned' as const },
  'PAN-15': { issueId: 'PAN-15', state: 'changes-requested' as const },
};

const HELPER_CONVERSATION_PENDING_INPUT = {
  name: 'helper',
  title: 'Helper conversation',
  issueId: null,
  pendingAskUserQuestion: {
    toolUseId: 'toolu_helper',
    askedAt: '2026-11-14T11:56:00.000Z',
    questions: [{ question: 'Pick a port?', options: [] }],
  },
};

const base5371 = flywheelStatus();
const LAST_TICK_5371: FlywheelLastTick = {
  ...base5371.lastTick!,
  needsYou: 'decide the release window',
  needsYouItems: [{ text: 'decide the release window' }],
} as FlywheelLastTick;

const ROUTES_5371: Record<string, unknown> = {
  '/api/flywheel/status': { ...base5371, lastTick: LAST_TICK_5371 },
  '/api/conversations': [],
  '/api/registered-projects': [],
  '/api/conversations/pending-input': [HELPER_CONVERSATION_PENDING_INPUT],
  '/api/agent-requests': { requests: [] },
  '/api/fleet/needs-you': { machines: [], unreachable: [] },
  '/api/registry/features': { entries: [] },
  '/api/metrics/summary': { today: { totalCost: 0 } },
  '/api/issues/resource-allocated?scan=1&kept=1': [],
};

describe('top bar and Simple Home counts agree (PAN-5371)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    useUiMode.setState({ mode: 'simple', simpleIssueId: null });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      return url in ROUTES_5371 ? Response.json(ROUTES_5371[url]) : new Response('not found', { status: 404 });
    }));
    seedDashboardStore({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: ISSUES_5371,
      agentsById: AGENTS_5371,
      derivedIssueStateByIssueId: DERIVED_5371,
      activityFeedByKey: FEED_ROWS,
    } as Parameters<typeof seedDashboardStore>[0]);
  });

  afterEach(() => {
    cleanup(); // First: a mounted page answers the store's reset with a request.
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows the same Needs-you count and cards on Simple Home as the top bar', async () => {
    const state = useDashboardStore.getState();
    const subjects = [
      ...selectPendingInputSubjects(state),
      {
        agentId: 'helper',
        source: 'conversation' as const,
        issueId: undefined,
        kinds: ['askUserQuestion'],
        pendingAskUserQuestion: HELPER_CONVERSATION_PENDING_INPUT.pendingAskUserQuestion,
        permissionRequestIds: [],
        conversationTitle: HELPER_CONVERSATION_PENDING_INPUT.title,
        since: HELPER_CONVERSATION_PENDING_INPUT.pendingAskUserQuestion.askedAt,
      },
    ];
    const decisions = subjects.map((s) => ({ id: s.agentId, source: s.source, label: s.agentId, kinds: s.kinds })) as unknown as Decision[];
    const expectedNeedsYou = buildNeedsYouItems({
      subjects,
      resolution: {
        answeredToolUseIds: new Set(),
        dismissedSubjectIds: new Set(),
        resolvedPlanToolUseIds: new Set(),
        dismissedPlanSubjectIds: new Set(),
      },
      derived: state.derivedIssueStateByIssueId,
      flywheelRows: needsYouRows(LAST_TICK_5371),
      decisions,
      issueTitles: new Map(),
      projectOf: buildProjectResolver([], []),
      feedRows: Object.values(FEED_ROWS),
    });

    const expectedKeys = new Set(expectedNeedsYou.map((item) => item.key));
    expect(expectedKeys).toContain('issue:PAN-11');
    expect(expectedKeys).toContain('issue:PAN-12');
    expect(expectedKeys).toContain('conversation:helper');
    expect([...expectedKeys].some((k) => k.startsWith('flywheel:'))).toBe(true);
    expect(expectedKeys.has('issue:PAN-13')).toBe(false);
    expect(expectedKeys.has('issue:PAN-14')).toBe(false);
    expect(expectedKeys.has('issue:PAN-15')).toBe(false);

    const N = countNeedsYou(expectedNeedsYou);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <NeedsYouIndicator />
          <SimpleHomePage />
        </DialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent(`Needs you · ${N}`));
    await waitFor(() => expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent(new RegExp(`^${N}need you$`)));

    const cards = screen.getAllByTestId('simple-needs-you-card');
    expect(cards).toHaveLength(N);
    expect(new Set(cards.map((c) => c.getAttribute('data-needs-you-key')))).toEqual(expectedKeys);

    const readyToStart = screen.getByTestId('simple-ready-to-start');
    expect(within(readyToStart).getByText(/Write onboarding docs/)).toBeInTheDocument();

    // PAN-12 is a Needs-you card — it must not also appear under Working now.
    expect(screen.getAllByText(/Dashboard flakiness investigation/)).toHaveLength(1);

    // PAN-6033: the displaced stuck/problems reasons are Working now rows, not Needs-you cards.
    const troubleRows = screen.getAllByTestId('simple-trouble-row');
    expect(troubleRows).toHaveLength(2);
    expect(troubleRows.some((row) => within(row).queryByText(/Flaky E2E test investigation/))).toBe(true);
    expect(troubleRows.some((row) => within(row).queryByText(/Review findings on the ingest job/))).toBe(true);

    const flywheelKey = [...expectedKeys].find((k) => k.startsWith('flywheel:'))!;
    const flywheelCard = cards.find((c) => c.getAttribute('data-needs-you-key') === flywheelKey)!;
    expect(within(flywheelCard).getByText('A decision is waiting')).toBeInTheDocument();

    const simpleHomeRoot = container.querySelector('[data-component="simple-home-page"]') as HTMLElement;
    expect(within(simpleHomeRoot).queryByText(/flywheel/i)).toBeNull();
  });
});

// PAN-5413 — the Kanban board's Needs-you strip must agree with the top bar,
// using the same shared selector. Reuses the PAN-5371 fixture, which already
// holds every counted source and every displaced Simple reason.
function computeExpectedNeedsYou5413() {
  const state = useDashboardStore.getState();
  const subjects = [
    ...selectPendingInputSubjects(state),
    {
      agentId: 'helper',
      source: 'conversation' as const,
      issueId: undefined,
      kinds: ['askUserQuestion'],
      pendingAskUserQuestion: HELPER_CONVERSATION_PENDING_INPUT.pendingAskUserQuestion,
      permissionRequestIds: [],
      conversationTitle: HELPER_CONVERSATION_PENDING_INPUT.title,
      since: HELPER_CONVERSATION_PENDING_INPUT.pendingAskUserQuestion.askedAt,
    },
  ];
  const decisions = subjects.map((s) => ({ id: s.agentId, source: s.source, label: s.agentId, kinds: s.kinds })) as unknown as Decision[];
  return buildNeedsYouItems({
    subjects,
    resolution: {
      answeredToolUseIds: new Set(),
      dismissedSubjectIds: new Set(),
      resolvedPlanToolUseIds: new Set(),
      dismissedPlanSubjectIds: new Set(),
    },
    derived: state.derivedIssueStateByIssueId,
    flywheelRows: needsYouRows(LAST_TICK_5371),
    decisions,
    issueTitles: new Map(),
    projectOf: buildProjectResolver([], []),
    feedRows: Object.values(FEED_ROWS),
  });
}

describe('top bar and Kanban Needs-you strip counts agree (PAN-5413)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      return url in ROUTES_5371 ? Response.json(ROUTES_5371[url]) : new Response('not found', { status: 404 });
    }));
    seedDashboardStore({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: ISSUES_5371,
      agentsById: AGENTS_5371,
      derivedIssueStateByIssueId: DERIVED_5371,
      activityFeedByKey: FEED_ROWS,
    } as Parameters<typeof seedDashboardStore>[0]);
  });

  afterEach(() => {
    cleanup(); // First: a mounted page answers the store's reset with a request.
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows the same Needs-you count and rows on the Kanban strip as the top bar', async () => {
    const expectedNeedsYou = computeExpectedNeedsYou5413();
    const expectedKeys = new Set(expectedNeedsYou.map((item) => item.key));
    expect(expectedKeys).toContain('issue:PAN-11');
    expect(expectedKeys).toContain('issue:PAN-12');
    expect(expectedKeys).toContain('conversation:helper');
    expect([...expectedKeys].some((k) => k.startsWith('flywheel:'))).toBe(true);
    expect(expectedKeys.has('issue:PAN-13')).toBe(false);
    expect(expectedKeys.has('issue:PAN-14')).toBe(false);
    expect(expectedKeys.has('issue:PAN-15')).toBe(false);

    const N = countNeedsYou(expectedNeedsYou);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <NeedsYouIndicator />
          <NeedsYouStrip onOpenIssue={vi.fn()} />
        </DialogProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent(`Needs you · ${N}`));
    await waitFor(() => expect(screen.getByTestId('needs-you-strip-count')).toHaveTextContent(`${N}`));

    const rows = screen.getAllByTestId('needs-you-strip-row');
    expect(rows).toHaveLength(6);
    expect(rows.map((r) => r.getAttribute('data-needs-you-key'))).toEqual(expectedNeedsYou.slice(0, 6).map((item) => item.key));
    expect(screen.getByTestId('needs-you-strip-more')).toHaveTextContent(`+${N - 6} more in Loop`);

    const readyToStart = screen.getByTestId('needs-you-strip-ready-to-start');
    expect(within(readyToStart).getByText(/Write onboarding docs/)).toBeInTheDocument();
    expect(within(readyToStart).getByRole('button', { name: 'Start work' })).toBeInTheDocument();

    const havingTrouble = screen.getByTestId('needs-you-strip-having-trouble');
    expect(within(havingTrouble).getByText(/Flaky E2E test investigation/)).toBeInTheDocument();
    expect(within(havingTrouble).getByText(/Review findings on the ingest job/)).toBeInTheDocument();

    for (const row of rows) {
      expect(within(row).queryByText(/Write onboarding docs/)).toBeNull();
      expect(within(row).queryByText(/Flaky E2E test investigation/)).toBeNull();
      expect(within(row).queryByText(/Review findings on the ingest job/)).toBeNull();
    }
  });
});

// PAN-7283 — the Activity feed lists exactly what the top bar counts, no more and no less.
// Same fixture as the two suites above.
describe('the Activity feed lists what the top bar counts (PAN-7283)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    const routes: Record<string, unknown> = {
      ...ROUTES_5371,
      '/api/activity/feed': { rows: [] },
      '/api/flywheel/status': {
        ...base5371,
        lastTick: { ...LAST_TICK_5371, needsYouItems: [{ text: 'decide the release window' }, { text: 'PAN-13 needs a sign-in <https://example.com/console>' }] },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      return url in routes ? Response.json(routes[url]) : new Response('not found', { status: 404 });
    }));
    seedDashboardStore({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: ISSUES_5371,
      agentsById: AGENTS_5371,
      derivedIssueStateByIssueId: DERIVED_5371,
      activityFeedByKey: FEED_ROWS,
    } as Parameters<typeof seedDashboardStore>[0]);
  });

  afterEach(() => {
    cleanup(); // First: a mounted page answers the store's reset with a request.
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  it('shows a Flywheel request, its link and an issue that needs you, each with the top bar action', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <NeedsYouIndicator />
          <ActivityFeed selectedProjectKey={null} />
        </DialogProvider>
      </QueryClientProvider>,
    );

    // PAN-11's question, the helper's question, PAN-12's attention, the two Flywheel requests and the three Activity rows.
    await waitFor(() => expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent('Needs you · 8'));
    const section = screen.getByRole('region', { name: 'Needs you' });
    expect(section).toHaveTextContent('Needs you 8');
    expect(section.querySelectorAll('ul > li')).toHaveLength(8);
    expect(within(section).getByTestId('needs-you-row-PAN-21')).toHaveTextContent('The work agent could not start.');
    expect(within(section).getByTestId('needs-you-row-PAN-22')).toHaveTextContent('Open conversation');
    expect(within(section).getByTestId('needs-you-system-row')).toHaveTextContent('Memory is critical');
    expect(within(section).getByTestId('needs-you-row-PAN-12')).toHaveTextContent('Dashboard flakiness investigation');

    const [release, signIn] = within(section).getAllByTestId('needs-you-flywheel-row');
    expect(release).toHaveTextContent('decide the release window');
    expect(signIn).toHaveTextContent('Write onboarding docs');
    expect(signIn).toHaveTextContent('PAN-13 needs a sign-in');
    expect(within(signIn!).getByRole('link')).toHaveAttribute('href', 'https://example.com/console');
    expect(within(release!).queryByRole('link')).not.toBeInTheDocument();

    fireEvent.click(within(release!).getByRole('button', { name: 'Open Flywheel' }));
    expect(window.location.pathname).toBe('/flywheel');
  });
});

// PAN-7255 — while a project is missing, every count of what needs you carries the mark, on both Home pages.
describe.each([
  ['Advanced Home', 'advanced', HomePage],
  ['Simple Home', 'simple', SimpleHomePage],
] as const)('counts of what needs you while a project is missing: %s (PAN-7255)', (_name, mode, Page) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    useUiMode.setState({ mode, simpleIssueId: null });
    useNeedsYouPush.setState({ gaps: { waiting: [{ key: 'zed', name: 'Zed' }], failed: [], old: [], unreadable: [] } });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/conversations/pending-input') return Response.json([]);
      if (url === '/api/flywheel/status') return new Response('not found', { status: 404 });
      return url in ROUTES_5371 ? Response.json(ROUTES_5371[url]) : new Response('not found', { status: 404 });
    }));
  });
  afterEach(() => {
    cleanup(); // First: a mounted page answers the store's reset with a request.
    useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS, firstAnswers: null });
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  let client: QueryClient;
  // A request that ends after the test would reach the network.
  const settled = () => waitFor(() => expect(client.isFetching()).toBe(0));
  const show = (issuesRaw: Issue[], agentsById: Record<string, AgentSnapshot>, derived: Record<string, unknown>) => {
    seedDashboardStore({ ...INITIAL_READ_MODEL_STATE, issuesRaw, agentsById, derivedIssueStateByIssueId: derived } as Parameters<typeof seedDashboardStore>[0]);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DialogProvider>
          <NeedsYouIndicator />
          <NeedsYouStrip onOpenIssue={() => {}} />
          <Page />
        </DialogProvider>
      </QueryClientProvider>,
    );
  };

  it('never shows a plain zero, also on a page without any issue yet', async () => {
    show([], {}, {});
    await waitFor(() => expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent(/^–need you$/));
    expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent('Needs you · –');
    expect(screen.queryByText(/^Nothing needs you/)).toBeNull();
    await settled();
  });

  it('shows no digit anywhere while the sources have not answered, although items are known (PAN-7795)', async () => {
    window.localStorage.clear(); // The top bar would show the last number in grey.
    beginFirstAnswers();
    show(ISSUES_5371, AGENTS_5371, DERIVED_5371);
    await waitFor(() => expect(screen.getAllByTestId('needs-you-strip-row').length).toBeGreaterThan(0));
    await settled();
    expect(screen.getByTestId('flywheel-needs-you-indicator').textContent).not.toMatch(/\d/);
    expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent(/^–need you$/);
    expect(screen.getByTestId('needs-you-strip-count')).toHaveTextContent(/^–$/);
    expect(document.getElementById('home-needs')!.querySelector('h2')!.parentElement!.textContent).not.toMatch(/\d/);
    expect(screen.getByTestId('needs-you-gap')).toHaveTextContent('Still reading what needs you.');
  });

  it('shows the same marked number in the top bar, the status line, the section and the board strip', async () => {
    show(ISSUES_5371, AGENTS_5371, DERIVED_5371);
    await waitFor(() => expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent('Needs you · 2+'));
    expect(screen.getByTestId('home-status-needs-you')).toHaveTextContent(/^2\+need you$/);
    expect(screen.getByTestId('needs-you-strip-count')).toHaveTextContent(/^2\+$/);
    expect(document.getElementById('home-needs')!.querySelector('h2')!.parentElement!).toHaveTextContent('2+');
    expect(screen.getByTestId('needs-you-gap')).toHaveTextContent('Not complete: still reading Zed.');
    await settled();
  });
});
