/** PAN-6732 WI-7: the one feed both /activity and the right column mount. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedEntryRow, FeedIssueRow, FeedRow, IssueActivityResponse, MemoryObservation } from '@overdeck/contracts';
import { DialogProvider } from '../../DialogProvider';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { useConnectionState } from '../../../lib/connectionState';
import { registerDrawerHost } from '../../../lib/openIssue';
import { useDashboardStore } from '../../../lib/store';
import { pickupStateAnswer } from '../../../test-utils/pickupStateAnswer';
import * as useDecisionsModule from '../../../lib/useDecisions';
import type { Decision } from '../../../lib/useDecisions';
import { useNewConversationDialogStore } from '../../newConversation/newConversationDialogStore';
import type { ConversationFeedRow } from '../../sessionFeed/types';
import { ActivityFeed } from '../ActivityFeed';

const scope = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', async (importOriginal) => {
  const sonner = await importOriginal<typeof import('sonner')>();
  return { ...sonner, toast: Object.assign(vi.fn(), sonner.toast, { error: toastError }) };
});
vi.mock('../../frame/deck/useProjectScope', () => ({ useProjectScope: scope }));
vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const NOW = new Date('2026-12-18T19:16:00');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();

function issueRow(issueId: string, minutesAgo: number, overrides: Partial<FeedIssueRow> = {}): FeedIssueRow {
  return {
    kind: 'issue', key: `issue:${issueId}`, issueId, projectKey: 'overdeck', title: `Title of ${issueId}`, stage: 'in-review',
    summary: 'Verification passed on PR #12.', at: at(minutesAgo), trail: [{ stage: 'working', at: at(minutesAgo + 30) }, { stage: 'in-review', at: at(minutesAgo) }],
    needsYou: false, prNumber: 12, retry: null, link: null, ...overrides,
  };
}

function entryRow(id: string, minutesAgo: number, overrides: Partial<FeedEntryRow> = {}): FeedEntryRow {
  return {
    kind: 'entry', key: `entry:${id}`, family: 'other', source: 'dashboard', level: 'info', message: 'Something changed', details: null,
    at: at(minutesAgo), since: at(minutesAgo), needsYou: false, link: null, ...overrides,
  };
}

function conversation(overrides: Partial<ConversationFeedRow>): ConversationFeedRow {
  return { id: 7, name: 'conv-seven', createdAt: at(20), lastAttachedAt: null, issueId: null, title: 'Fix the login page', harness: 'codex', status: 'active', ...overrides };
}

let timeline: IssueActivityResponse;
let conversations: ConversationFeedRow[];
let feedResponse: () => Response | Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;
let decisions: Decision[];
let unregisterDrawer = () => {};

function setRows(...rows: FeedRow[]) {
  act(() => useDashboardStore.setState({ activityFeedByKey: Object.fromEntries(rows.map((row) => [row.key, row])) }));
}

function renderFeed(selectedProjectKey: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider><ActivityFeed selectedProjectKey={selectedProjectKey} /></DialogProvider>
    </QueryClientProvider>,
  );
}

const section = (name: string) => screen.getByRole('region', { name });
const timelineCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/activity') && String(input).includes('/api/issues/')).length;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  unregisterDrawer = registerDrawerHost();
  window.history.replaceState(null, '', '/activity');
  scope.mockReturnValue({ projectConvIdSet: new Set(), projectIssueIds: [], selectedRegisteredProject: undefined });
  decisions = [];
  vi.spyOn(useDecisionsModule, 'useDecisions').mockImplementation(() => decisions);
  conversations = [];
  timeline = { issueId: 'PAN-1', title: null, trail: [], items: [] };
  feedResponse = () => Response.json({ rows: [] });
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/activity/feed') return feedResponse();
    if (url === '/api/conversations') return Response.json(conversations);
    if (url.startsWith('/api/issues/') && url.endsWith('/activity')) return Response.json(timeline);
    if (url === '/api/orders') return Response.json({ books: [] });
    if (url.startsWith('/api/backlog/issue-state')) return pickupStateAnswer();
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  useDashboardStore.setState({ activityFeedByKey: {}, observationsByIssueId: {}, recentActivity: [], agentsById: {}, issuesRaw: [], derivedIssueStateByIssueId: {} });
  useAskUserQuestionUiStore.setState({ reopenId: null, reopenNonce: 0 });
  useConnectionState.setState({ streamLive: true });
});

afterEach(() => {
  cleanup();
  unregisterDrawer();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ActivityFeed rows', () => {
  it('renders issue title and one badge', () => {
    setRows(issueRow('PAN-1', 3));
    renderFeed();

    const row = within(section('Last hour')).getByTestId('feed-row-PAN-1');
    expect(row).toHaveTextContent('PAN-1');
    expect(within(row).getByText('Title of PAN-1')).toBeInTheDocument();
    expect(within(row).getByText('Verification passed on PR #12.')).toBeInTheDocument();
    expect(within(row).getByText('3m')).toBeInTheDocument();
    const badges = within(row).getAllByTestId('feed-badge');
    expect(badges.map((badge) => badge.textContent)).toEqual(['In review']);
    expect(badges[0]).toHaveClass('badge-bg-signal-review', 'badge-border-signal-review');
  });

  it("falls back to the issue list's title while the server has none", () => {
    useDashboardStore.setState({ issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'From the issue list' }] });
    setRows(issueRow('PAN-1', 3, { title: null }));
    renderFeed();
    expect(screen.getByText('From the issue list')).toBeInTheDocument();
  });

  it('shows the word of now, and the past in its timeline (PAN-8028)', async () => {
    timeline = { issueId: 'PAN-1', title: null, trail: [{ stage: 'planned', at: at(3) }], items: [] };
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'in-review' } } });
    setRows(issueRow('PAN-1', 3, { stage: 'planned' }), issueRow('PAN-2', 4, { stage: 'planned' }));
    renderFeed();
    const badge = (id: string) => within(screen.getByTestId(`feed-row-${id}`)).getByTestId('feed-badge');
    expect(badge('PAN-1')).toHaveTextContent(/^In review$/);
    // The store has no state of this one: its newest event is all that is known.
    expect(badge('PAN-2')).toHaveTextContent(/^Planned, not started$/);
    fireEvent.click(within(screen.getByTestId('feed-row-PAN-1')).getByRole('button', { name: 'Show details of PAN-1' }));
    expect(await screen.findByTestId('stage-trail')).toHaveTextContent('Planned, not started');
  });

  it('opens the drawer from an issue row; only the arrow unfolds it (PAN-8027)', () => {
    setRows(issueRow('PAN-1', 3), issueRow('PAN-2', 5, { needsYou: true, stage: 'needs-you' }));
    renderFeed();
    for (const [testId, issueId] of [['feed-row-PAN-1', 'PAN-1'], ['needs-you-row-PAN-2', 'PAN-2']] as const) {
      const row = screen.getByTestId(testId);
      const link = within(row).getByRole('link', { name: new RegExp(`Title of ${issueId}`) });
      expect(link).toHaveAttribute('href', `/issues/${issueId}`);
      fireEvent.click(link);
      expect(useDashboardStore.getState().drawer.issueId).toBe(issueId);
      expect(window.location.pathname).toBe('/activity');
      expect(within(row).getByRole('button', { name: `Show details of ${issueId}` })).toHaveAttribute('aria-expanded', 'false');
      act(() => useDashboardStore.getState().closeIssue());
    }
  });

  it('expands to the timeline', async () => {
    timeline = {
      issueId: 'PAN-1', title: null,
      trail: [{ stage: 'working', at: at(33) }, { stage: 'in-review', at: at(3) }],
      items: [
        { id: 'fact:2', at: at(3), kind: 'stage', stage: 'in-review', text: 'PR #12 opened, review requested.', details: null, level: 'info', source: null, link: null },
        { id: 'a1', at: at(10), kind: 'activity', stage: null, text: 'Sync with main: clean merge.', details: null, level: 'info', source: 'cloister', link: null },
      ],
    };
    useDashboardStore.setState({
      observationsByIssueId: { 'PAN-1': [{ id: 'o1', issueId: 'PAN-1', timestamp: at(5), actionStatus: 'in_progress', summary: 'Re-running the failing shard' } as unknown as MemoryObservation] },
    });
    setRows(issueRow('PAN-1', 3));
    renderFeed();

    const button = within(screen.getByTestId('feed-row-PAN-1')).getByRole('button', { name: 'Show details of PAN-1' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(timelineCalls()).toBe(0);
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');

    expect(await screen.findByTestId('stage-trail')).toHaveTextContent(/Building.*→.*In review/);
    const lines = within(screen.getByTestId('issue-timeline')).getAllByRole('listitem');
    expect(lines.map((line) => line.textContent)).toEqual([
      expect.stringContaining('PR #12 opened, review requested.'),
      expect.stringContaining('Agent status: "Re-running the failing shard"'),
      expect.stringContaining('Sync with main: clean merge.'),
    ]);
    expect(lines.map((line) => line.hasAttribute('data-quiet'))).toEqual([false, true, true]);

    fireEvent.click(screen.getByRole('button', { name: 'Full timeline' }));
    expect(useDashboardStore.getState().drawer).toMatchObject({ issueId: 'PAN-1', tab: 'activity' });
  });

  it('reads the timeline again when the issue gets a new feed row', async () => {
    setRows(issueRow('PAN-1', 3));
    renderFeed();
    fireEvent.click(within(screen.getByTestId('feed-row-PAN-1')).getByRole('button', { name: 'Show details of PAN-1' }));
    await waitFor(() => expect(timelineCalls()).toBe(1));

    setRows(issueRow('PAN-1', 0, { stage: 'approved', summary: 'Review approved.' }));
    await waitFor(() => expect(timelineCalls()).toBe(2));
  });

  it('says when the timeline could not be loaded, and tries again', async () => {
    setRows(issueRow('PAN-1', 3));
    renderFeed();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).includes('/api/issues/') ? new Response('no', { status: 500 }) : answer(input, init)));
    fireEvent.click(within(screen.getByTestId('feed-row-PAN-1')).getByRole('button', { name: 'Show details of PAN-1' }));

    expect(await screen.findByText(/timeline could not be loaded/)).toBeInTheDocument();
    fetchMock.mockImplementation(answer);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Nothing was recorded/)).toBeInTheDocument();
  });

  it('group expands to its members', () => {
    setRows(...[1, 2, 3, 4].map((n) => issueRow(`PAN-${n}`, n, { stage: 'planning', summary: 'Planning started.' })));
    renderFeed();

    const row = within(section('Last hour')).getByTestId('feed-group-row');
    expect(row).toHaveTextContent('4 issues started planning');
    expect(row).toHaveTextContent('PAN-1, PAN-2, PAN-3 and 1 more');
    expect(within(row).queryByText('Title of PAN-4')).not.toBeInTheDocument();

    fireEvent.click(within(row).getByRole('button', { expanded: false }));
    fireEvent.click(within(row).getByRole('link', { name: /Title of PAN-4/ }));
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-4');
  });

  it('places rows by time and moves them while the page stays open', () => {
    setRows(issueRow('PAN-1', 59), issueRow('PAN-2', 180), issueRow('PAN-3', 20 * 60));
    renderFeed();
    expect(within(section('Last hour')).getByTestId('feed-row-PAN-1')).toHaveTextContent('59m');
    expect(within(section('Earlier today')).getByTestId('feed-row-PAN-2')).toHaveTextContent('4:16 PM');
    expect(within(section('Before today')).getByTestId('feed-row-PAN-3')).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(2 * 60_000));
    expect(screen.queryByRole('region', { name: 'Last hour' })).not.toBeInTheDocument();
    expect(within(section('Earlier today')).getByTestId('feed-row-PAN-1')).toBeInTheDocument();
  });

  it('collapses the restarts of a day, and gives every system row a destination', () => {
    setRows(
      ...[1, 2, 3].map((n) => entryRow(`dashboard-restart:${n}`, n * 60, { family: 'restart', message: 'Dashboard restarted via pan reload (5.8s)', link: '/conv/4354' })),
      entryRow('grant', 90, { message: 'MCP sign-in approved for "Claude"', link: '/settings/anywhere' }),
    );
    renderFeed();

    const rows = within(section('System')).getAllByTestId('feed-system-row');
    expect(rows[0]).toHaveTextContent('Dashboard restarted 3 times today');
    fireEvent.click(within(rows[0]!).getByRole('button'));
    expect(within(rows[0]!).getAllByRole('listitem')).toHaveLength(3);
    fireEvent.click(within(rows[1]!).getByRole('button'));
    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Open Settings' }));
    expect(window.location.pathname).toBe('/settings/anywhere');
  });

  it('places conversations and gauntlet runs by time; a conversation row opens it', async () => {
    conversations = [
      conversation({}),
      conversation({ id: 8, name: 'conv-lane', title: null, gauntletRun: 'india', laneKey: 'alpha', laneRole: 'builder', createdAt: at(120), status: 'active' }),
      conversation({ id: 9, name: 'conv-old', title: 'Three days old', createdAt: at(3 * 24 * 60) }),
    ];
    setRows(issueRow('PAN-1', 5), issueRow('PAN-2', 40));
    renderFeed();

    const row = await within(section('Last hour')).findByTestId('conversation-feed-row');
    expect(within(section('Last hour')).getAllByTestId(/^feed-row-PAN|^conversation-feed-row$/).map((node) => node.dataset['testid']))
      .toEqual(['feed-row-PAN-1', 'conversation-feed-row', 'feed-row-PAN-2']);
    expect(within(section('Earlier today')).getByTestId('gauntlet-run-feed-row')).toHaveTextContent('INDIA');
    expect(screen.queryByText('Three days old')).not.toBeInTheDocument();

    fireEvent.click(within(row).getByRole('button'));
    expect(window.location.pathname).toBe('/conv/conv-seven');
  });

  it('follows the selected project by its registry key, and hides system rows there', async () => {
    conversations = [conversation({}), conversation({ id: 70, name: 'conv-other', title: 'Another project' })];
    scope.mockReturnValue({ projectConvIdSet: new Set([7]), projectIssueIds: [], selectedRegisteredProject: { key: 'lexerra', name: 'Lexerra' } });
    setRows(issueRow('PAN-1', 3), issueRow('LEX-1', 4, { projectKey: 'lexerra' }), entryRow('grant', 5), issueRow('PAN-9', 6, { needsYou: true, stage: 'needs-you' }));
    renderFeed('Lexerra');

    expect(scope).toHaveBeenCalledWith('Lexerra');
    expect(screen.getByTestId('feed-row-LEX-1')).toBeInTheDocument();
    expect(await screen.findByText('Fix the login page')).toBeInTheDocument();
    expect(screen.queryByText('Another project')).not.toBeInTheDocument();
    expect(screen.queryByTestId('feed-row-PAN-1')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'System' })).not.toBeInTheDocument();
    // Needs you is the one place a decision is found again, whatever project is selected.
    expect(within(section('Needs you')).getByTestId('needs-you-row-PAN-9')).toBeInTheDocument();
  });
});

describe('ActivityFeed states', () => {
  it('asks nothing before the stream is live, and shows its loading rows (PAN-7515)', async () => {
    useConnectionState.setState({ streamLive: false });
    feedResponse = () => Response.json({ rows: [issueRow('PAN-1', 3)] });
    const reads = () => fetchMock.mock.calls.filter(([input]) => String(input) === '/api/activity/feed').length;
    renderFeed();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByRole('status', { name: 'Loading activity' })).toBeInTheDocument();
    expect(reads()).toBe(0);
    act(() => useConnectionState.setState({ streamLive: true }));
    expect(await screen.findByTestId('feed-row-PAN-1')).toBeInTheDocument();
    expect(reads()).toBe(1);
  });

  it('shows a loading state, then the rows the request returns', async () => {
    let answer!: (response: Response) => void;
    feedResponse = () => new Promise<Response>((resolve) => { answer = resolve; });
    renderFeed();
    expect(screen.getByRole('status', { name: 'Loading activity' })).toBeInTheDocument();
    await waitFor(() => expect(answer).toBeDefined());
    await act(async () => answer(Response.json({ rows: [issueRow('PAN-1', 3)] })));
    expect(await screen.findByTestId('feed-row-PAN-1')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading activity' })).not.toBeInTheDocument();
  });

  it('says nothing happened only once the feed has answered', async () => {
    renderFeed();
    expect(screen.queryByTestId('activity-feed-empty')).not.toBeInTheDocument();
    expect(await screen.findByTestId('activity-feed-empty')).toHaveTextContent('Nothing happened in the last 24 hours');
  });

  it('reports a failed load instead of an empty day', async () => {
    feedResponse = () => new Response('no', { status: 500 });
    renderFeed();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.queryByTestId('activity-feed-empty')).not.toBeInTheDocument();
    feedResponse = () => Response.json({ rows: [issueRow('PAN-1', 3)] });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('feed-row-PAN-1')).toBeInTheDocument();
  });
});

const question: Decision = {
  id: 'agent-pan-1', source: 'agent', label: 'PAN-1 — Draft the map', issueId: 'PAN-1', issueTitle: 'Draft the map', kinds: ['askUserQuestion'],
  pendingAskUserQuestion: { toolUseId: 't1', askedAt: at(4), questions: [{ question: 'How should this proceed?', header: 'Blocked', options: [{ label: 'Wait' }] }] },
  since: at(4), blocking: true,
} as unknown as Decision;

describe('Needs you', () => {
  it('lists a pending question with Answer', () => {
    decisions = [question];
    renderFeed();

    const row = within(section('Needs you')).getByTestId('needs-you-row-agent-pan-1');
    expect(within(row).getByText('Draft the map')).toBeInTheDocument();
    expect(row).toHaveTextContent('The work agent asks: How should this proceed?');
    expect(within(row).getByTestId('feed-badge')).toHaveTextContent('Needs you');
    fireEvent.click(within(row).getByRole('button', { name: 'Answer' }));
    expect(useAskUserQuestionUiStore.getState().reopenId).toBe('agent-pan-1');
    fireEvent.click(within(row).getByRole('button', { name: 'Open issue' }));
    expect(useDashboardStore.getState().drawer.issueId).toBe('PAN-1');
  });

  it('shows one item for an issue that a decision and a feed row both name', () => {
    decisions = [question];
    setRows(issueRow('PAN-1', 4, { needsYou: true, stage: 'needs-you', summary: 'How should this proceed?' }), issueRow('PAN-2', 5, { needsYou: true, stage: 'needs-you', summary: 'The review stalled.' }));
    renderFeed();
    expect(section('Needs you')).toHaveTextContent('Needs you 2');
    expect(within(section('Needs you')).getAllByText('PAN-1')).toHaveLength(1);
    expect(within(section('Needs you')).getByTestId('needs-you-row-PAN-2')).toHaveTextContent('The review stalled.');
  });

  it('an MCP sign-in keeps its own controls', () => {
    decisions = [{
      id: 'appr-1', source: 'agent', label: 'Claude Desktop', kinds: ['mcpSignIn'], since: at(1), blocking: true,
      mcpSignIn: { id: 'appr-1', clientId: 'odc_test', clientName: 'Claude Desktop', redirectHost: 'claude.ai', requestedLevel: 'read', ingress: null, clientIp: '127.0.0.1', createdAt: at(1), expiresAt: at(-9) },
    } as unknown as Decision];
    renderFeed();

    const card = within(section('Needs you')).getByTestId('mcp-sign-in-card');
    expect(within(card).getByRole('textbox', { name: 'Code from the sign-in page' })).toBeInTheDocument();
    expect(within(card).getByRole('combobox', { name: 'Access level' })).toHaveValue('read');
    expect(within(card).getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(within(card).getByRole('button', { name: 'Deny' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Answer' })).not.toBeInTheDocument();
  });

  it('an agent request keeps its own card', () => {
    decisions = [{
      id: 'req-1', source: 'agent', label: 'agent-pan-1', kinds: ['secretRequest'], since: at(1), blocking: true,
      agentRequest: { id: 'req-1', kind: 'secret', name: 'OPENAI_API_KEY', prompt: 'For the embeddings test', agentId: 'agent-pan-1', agentKind: 'agent', issueId: 'PAN-1', expiresAt: at(-9) },
    } as unknown as Decision];
    renderFeed();
    expect(section('Needs you')).toHaveTextContent('OPENAI_API_KEY');
    expect(screen.queryByRole('button', { name: 'Answer' })).not.toBeInTheDocument();
  });

  it('a held handoff offers its conversation and no Answer', () => {
    decisions = [{ id: 'conv-held', source: 'conversation', label: 'Bundle', kinds: ['heldKickoff'], since: at(30), blocking: false, heldKickoffFocus: 'Read the brief' }];
    renderFeed();

    const row = within(section('Needs you')).getByTestId('needs-you-row-conv-held');
    expect(row).toHaveTextContent('Read the brief');
    expect(row).toHaveTextContent('Held handoff — kickoff not sent');
    expect(within(row).queryByRole('button', { name: 'Answer' })).not.toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: 'Open conversation' }));
    expect(window.location.pathname).toBe('/conv/conv-held');
  });

  it('a connection to Claude that keeps breaking says so, and offers the conversation and no Answer (PAN-7651)', () => {
    const pendingQuestionPrompt = 'The connection to Claude keeps breaking. Overdeck stopped trying. Open it and send a message to go on.';
    decisions = [{ id: 'conv-talk', source: 'conversation', label: 'Talk', kinds: ['connectionBroke'], since: at(30), blocking: true, pendingQuestionPrompt }];
    renderFeed();
    const row = within(section('Needs you')).getByTestId('needs-you-row-conv-talk');
    expect(row).toHaveTextContent(pendingQuestionPrompt);
    expect(row).not.toHaveTextContent('Awaiting input');
    expect(within(row).queryByRole('button', { name: 'Answer' })).not.toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Open conversation' })).toBeInTheDocument();
  });

  it("a linked machine's agent is labelled and not answered here", () => {
    decisions = [{ ...question, id: '@env/agent-pan-1', remote: true, machineLabel: 'laptop' }];
    setRows(issueRow('PAN-1', 4, { needsYou: true, stage: 'could-not-start', summary: 'The work agent could not start.' }));
    renderFeed();
    const row = screen.getByTestId('needs-you-row-@env/agent-pan-1');
    expect(row).toHaveTextContent('on laptop');
    expect(within(row).getAllByRole('button')).toHaveLength(1);
    // The remote decision never hides this machine's own failure.
    expect(screen.getByTestId('needs-you-row-PAN-1')).toHaveTextContent('Could not start');
  });

  it('retries a start that gave up through the shared start action', async () => {
    useDashboardStore.setState({
      issuesRaw: [{ id: 'PAN-1', identifier: 'PAN-1', title: 'Draft the map', hasPlan: true, hasTasks: true, status: 'Todo', state: 'todo', project: { id: 'p1' } }],
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'planned' } },
    } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    setRows(issueRow('PAN-1', 4, { needsYou: true, stage: 'could-not-start', summary: 'The work agent could not start after 3 tries.', retry: 'agent-start' }));
    renderFeed();

    const row = within(section('Needs you')).getByTestId('needs-you-row-PAN-1');
    expect(within(row).getByTestId('feed-badge')).toHaveClass('badge-bg-destructive');
    fireEvent.click(within(row).getByRole('button', { name: 'Retry start' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => String(input) === '/api/agents' && init?.method === 'POST')).toBe(true));
  });

  describe('a row that waits for an agent (PAN-7274)', () => {
    const undelivered = (overrides: Partial<FeedIssueRow> = {}) => issueRow('PAN-7255', 4, {
      needsYou: true, stage: 'needs-you', alertId: 'feedback-undelivered:PAN-7255:2026-12-24T09:04:53.365Z', link: '/conv/20261224-e393',
      summary: 'The review of #7266 has reached nobody. Open the conversation that wrote the change, or start an agent.', ...overrides,
    });

    it('opens the conversation that wrote the change', () => {
      setRows(undelivered());
      renderFeed();
      const row = within(section('Needs you')).getByTestId('needs-you-row-PAN-7255');
      expect(row).toHaveTextContent('The review of #7266 has reached nobody.');
      fireEvent.click(within(row).getByRole('button', { name: 'Open conversation' }));
      expect(window.location.pathname).toBe('/conv/20261224-e393');
    });

    it('starts an agent on the feedback in the issue\'s workspace, also for an issue without a plan', async () => {
      const answer = fetchMock.getMockImplementation()!;
      let workspace: unknown = { exists: false };
      fetchMock.mockImplementation(async (input, init) => (String(input) === '/api/workspaces/PAN-7255' ? Response.json(workspace) : answer(input, init)));
      setRows(undelivered({ link: null }));
      renderFeed();
      const row = within(section('Needs you')).getByTestId('needs-you-row-PAN-7255');
      expect(within(row).queryByRole('button', { name: 'Open conversation' })).not.toBeInTheDocument();
      // Never the project's own checkout: without a workspace nothing opens.
      fireEvent.click(within(row).getByRole('button', { name: 'Start agent' }));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('workspace of PAN-7255 was not found')));
      expect(useNewConversationDialogStore.getState().open).toBe(false);

      workspace = { exists: true, path: '/repo/workspaces/feature-pan-7255' };
      fireEvent.click(within(row).getByRole('button', { name: 'Start agent' }));
      await waitFor(() => expect(useNewConversationDialogStore.getState().open).toBe(true));
      expect(useNewConversationDialogStore.getState()).toMatchObject({
        preset: { projectKey: 'overdeck', cwd: '/repo/workspaces/feature-pan-7255', issueId: 'PAN-7255', message: expect.stringContaining('pan review request PAN-7255') },
      });
      act(() => useNewConversationDialogStore.getState().close());
    });

    it('offers planning, not a start that would be refused, for an unstarted issue without a plan', () => {
      useDashboardStore.setState({
        issuesRaw: [{ id: 'PAN-7134', identifier: 'PAN-7134', title: 'Themes', hasPlan: false, status: 'Todo', state: 'todo', project: { id: 'p1' } }],
      } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
      setRows(issueRow('PAN-7134', 4, { needsYou: true, stage: 'needs-you', alertId: 'flywheel-startable:PAN-7134', link: '/flywheel', summary: 'Has been ready to start for 39 min.' }));
      renderFeed();
      const row = within(section('Needs you')).getByTestId('needs-you-row-PAN-7134');
      expect(within(row).getByRole('button', { name: 'Open Flywheel' })).toBeInTheDocument();
      expect(within(row).getByRole('button', { name: 'Plan and start…' })).toBeInTheDocument();
      expect(within(row).queryByRole('button', { name: 'Start agent' })).not.toBeInTheDocument();
    });
  });

  it('gives a pinned system row a destination when its producer sent no link', () => {
    setRows(entryRow('connector-access-request:r1', 1, { needsYou: true, message: 'Bot "Hermes" asks to connect' }));
    renderFeed();
    fireEvent.click(within(screen.getByTestId('needs-you-system-row')).getByRole('button', { name: 'Open Health' }));
    expect(window.location.pathname).toBe('/health');
  });

  it('pins a critical memory condition with Open Resources', () => {
    setRows(entryRow('memory-governor:x', 1, { family: 'memory', level: 'warn', needsYou: true, message: 'Swap fell to 0.0 GiB. Nothing has been stopped.', since: at(9), link: '/resources' }));
    renderFeed('Lexerra');
    const row = within(section('Needs you')).getByTestId('needs-you-system-row');
    expect(row).toHaveTextContent('Memory is critical');
    expect(within(row).getByTestId('feed-badge')).toHaveTextContent('Critical');
    fireEvent.click(within(row).getByRole('button', { name: 'Open Resources' }));
    expect(window.location.pathname).toBe('/resources');
  });
});
