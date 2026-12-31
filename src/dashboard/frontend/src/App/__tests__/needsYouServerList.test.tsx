/** PAN-7283: with the server's list, every surface shows that list, and this tab's answers take items out at once. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { INITIAL_READ_MODEL_STATE, type NeedsYouListItem } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActivityFeed } from '../../components/activityFeed/ActivityFeed';
import { DialogProvider } from '../../components/DialogProvider';
import { NeedsYouIndicator } from '../../components/flywheel/NeedsYouIndicator';
import { NeedsYouStrip } from '../../components/KanbanBoard/NeedsYouStrip';
import { MobileNeedsYou } from '../../components/mobile/MobileNeedsYou';
import { NeedsYouSync, STREAM_DOWN_MS } from '../../components/NeedsYouSync';
import { HomePage } from '../../pages/HomePage';
import { AGENT_QUESTIONS_QUERY_KEY, type AgentQuestion } from '../../lib/agentQuestions';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useConnectionState } from '../../lib/connectionState';
import { NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../../lib/needsYouPush';
import { dismissPlanUsageAlert } from '../../lib/planUsageAlerts';
import { useDashboardStore } from '../../lib/store';
import { seedDashboardStore } from '../../test-utils/renderCounter';
import { setTabHidden } from '../../test-utils/tabVisibility';

vi.mock('../../components/home/HomeComposer', () => ({ HomeComposer: () => null }));

const ASKED: AgentQuestion = {
  id: 'q-0000000a', askerKind: 'conversation', askerId: 'chat', askerLabel: 'Chat', askerEnded: false, issueId: null, title: 'Release today?', context: 'The build is ready.',
  choices: [{ label: 'Yes', effect: 'It ships.' }, { label: 'No', effect: 'It waits.' }], recommended: 0, careful: false, link: null, allowFreeAnswer: false, askedAt: '2026-12-24T01:00:00Z', status: 'open', answer: null, lastError: null,
};
const waits = (agentId: string) => ({
  agentId, source: 'conversation' as const, issueId: 'PAN-1', kinds: ['askUserQuestion'], permissionRequestIds: [], since: '', conversationTitle: `Chat ${agentId}`,
  pendingAskUserQuestion: { toolUseId: `tu-${agentId}`, askedAt: '', questions: [{ question: `${agentId} asks what?`, options: [] }] },
});
const pendingRow = (name: string) => ({ name, issueId: 'PAN-1', title: `Chat ${name}`, pendingAskUserQuestion: waits(name).pendingAskUserQuestion });
/** Only the server knows the failed start: the page's own feeds do not hold it. */
const LIST = [
  { key: 'issue:PAN-1', kind: 'pending-input', title: 'PAN-1', ask: '2 questions. First: a asks what?', issueId: 'PAN-1', subjects: [waits('a'), waits('b')] },
  { key: 'decision:q-0000000a', kind: 'decision', title: ASKED.title, ask: ASKED.context, decision: { id: ASKED.id, source: 'conversation', label: ASKED.title, kinds: ['agentQuestion'], since: ASKED.askedAt, blocking: false, agentQuestion: ASKED } },
  {
    key: 'issue:PAN-2', kind: 'issue', title: 'PAN-2', ask: 'The review reached no agent.', issueId: 'PAN-2', since: '2026-12-24T01:00:00Z',
    row: { kind: 'issue', key: 'issue:PAN-2', issueId: 'PAN-2', projectKey: 'overdeck', title: null, stage: 'needs-you', summary: 'The review reached no agent.', at: '2026-12-24T01:00:00Z', trail: [], needsYou: true, prNumber: null, retry: null, link: '/conv/chat', alertId: 'feedback-undelivered:PAN-2' },
  },
  { key: 'decision:@env/z', kind: 'decision', title: 'Far away', ask: 'Question waiting', decision: { id: '@env/z', source: 'conversation', label: 'Far away', kinds: ['askUserQuestion'], since: '', blocking: true, remote: true, machineLabel: 'laptop' } },
] as unknown as NeedsYouListItem[];

let served: NeedsYouListItem[] | undefined;
let pendingRows: unknown[];
/** How long the combined read takes. */
let feedsTake = 0;
let questions: AgentQuestion[];
const requested: string[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  requested.push(url);
  const path = url.split('?')[0]!;
  if (path === '/api/needs-you/feeds') {
    if (feedsTake > 0) await new Promise((resolve) => { setTimeout(resolve, feedsTake); });
    return Response.json({
      revision: 1, unanswered: [], ages: {},
      feeds: { pendingInput: pendingRows, agentRequests: { requests: [] }, questions: { questions, endedIds: [] }, fleet: { machines: [], unreachable: [] } },
      ...(served && url.includes('list=1') ? { list: served } : {}),
    });
  }
  if (path === '/api/questions') return Response.json({ questions, endedIds: [] });
  if (path === '/api/activity/feed') return Response.json({ rows: LIST.flatMap((item) => item.row ?? []) });
  if (path === '/api/conversations/pending-input') return Response.json(pendingRows);
  if (path === '/api/conversations' || path === '/api/registered-projects') return Response.json([]);
  return new Response('{}', { status: 404 });
});

let client: QueryClient;
function show(surfaces: React.ReactNode) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><DialogProvider><NeedsYouSync />{surfaces}</DialogProvider></QueryClientProvider>);
}
const topBar = () => screen.getByTestId('flywheel-needs-you-indicator');

describe('the server\'s Needs you list on the page (PAN-7283)', () => {
  beforeEach(() => {
    served = LIST;
    questions = [ASKED];
    pendingRows = [pendingRow('a'), pendingRow('b')];
    feedsTake = 0;
    requested.length = 0;
    vi.stubGlobal('fetch', fetchMock);
    seedDashboardStore({ ...INITIAL_READ_MODEL_STATE } as Parameters<typeof seedDashboardStore>[0]);
    act(() => useConnectionState.setState({ streamLive: true }));
  });
  afterEach(() => {
    cleanup();
    setTabHidden(false);
    useConnectionState.setState({ streamLive: false, liveSnapshot: false });
    useNeedsYouPush.setState({ pushed: false, gaps: NO_ISSUE_STATE_GAPS, list: null });
    useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set(), dismissedSubjectIds: new Set() });
    useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE });
    vi.unstubAllGlobals();
  });

  it('is what the top bar counts, the board strip counts and Activity lists, also what only the server knows', async () => {
    show(<><NeedsYouIndicator /><NeedsYouStrip onOpenIssue={() => {}} /><ActivityFeed selectedProjectKey={null} /></>);
    // Four entries, one of them with two questions: five answers are wanted.
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 5'));
    expect(screen.getByTestId('needs-you-strip-count')).toHaveTextContent(/^5$/);
    const section = screen.getByRole('region', { name: 'Needs you' });
    expect(section).toHaveTextContent('Needs you 5');
    expect(section.querySelectorAll('ul > li')).toHaveLength(4);
    expect(within(section).getByTestId('needs-you-several')).toHaveTextContent('2 questions');
    expect(within(section).getAllByRole('button', { name: 'Answer' }).length).toBeGreaterThanOrEqual(2);
  });

  it('offers the buttons of an Activity row, and both questions, in the panel and on the board strip', async () => {
    show(<><NeedsYouIndicator /><NeedsYouStrip onOpenIssue={() => {}} /></>);
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 5'));
    const strip = screen.getAllByTestId('needs-you-strip-row');
    const stripRow = (key: string) => strip.find((row) => row.getAttribute('data-needs-you-key') === key)!;
    expect(within(stripRow('issue:PAN-2')).getByRole('button', { name: 'Open conversation' })).toBeInTheDocument();
    expect(within(stripRow('issue:PAN-2')).getByRole('button', { name: 'Start agent' })).toBeInTheDocument();
    expect(stripRow('issue:PAN-1')).toHaveTextContent('2 questions');
    expect(within(stripRow('issue:PAN-1')).getByRole('button', { name: 'Question 2' })).toBeInTheDocument();

    fireEvent.click(topBar());
    const panel = screen.getByTestId('needs-you-panel');
    expect(panel).toHaveTextContent('2 questions. First: a asks what?');
    expect(within(panel).getByRole('button', { name: 'Start agent' })).toBeInTheDocument();
    // The card of the first entry is open, with both questions; closed, the row has a button for each.
    expect(within(within(panel).getByTestId('question-card')).getByText('b asks what?')).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Answer PAN-1' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Question 2' }));
    expect(window.location.pathname).toBe('/conv/b');
    expect(screen.queryByTestId('needs-you-panel')).toBeNull();
  });

  it('offers Retry start for a start that failed, on every surface with rows', async () => {
    seedDashboardStore({
      ...INITIAL_READ_MODEL_STATE,
      issuesRaw: [{ id: 'PAN-3', identifier: 'PAN-3', title: 'Draft the map', hasPlan: true, hasTasks: true, status: 'Todo', state: 'todo', project: { id: 'p1' } }],
      derivedIssueStateByIssueId: { 'PAN-3': { issueId: 'PAN-3', state: 'planned' } },
    } as unknown as Parameters<typeof seedDashboardStore>[0]);
    const row = { ...LIST[2]!.row!, key: 'issue:PAN-3', issueId: 'PAN-3', stage: 'could-not-start', retry: 'agent-start', alertId: 'final-failure:agent-start:PAN-3', summary: 'The work agent could not start.' };
    served = [{ key: 'issue:PAN-3', kind: 'issue', title: 'PAN-3', ask: row.summary, issueId: 'PAN-3', since: row.at, row } as NeedsYouListItem];
    // Home holds its rows until the store is live (PAN-8285).
    act(() => useConnectionState.setState({ liveSnapshot: true }));
    show(<><NeedsYouIndicator /><NeedsYouStrip onOpenIssue={() => {}} /><HomePage /><ActivityFeed selectedProjectKey={null} /></>);
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 1'));
    expect(within(screen.getByTestId('needs-you-strip-row')).getByRole('button', { name: 'Retry start' })).toBeInTheDocument();
    expect(within(await screen.findByTestId('home-needs-you-row')).getByRole('button', { name: 'Retry start' })).toBeInTheDocument();
    expect(within(screen.getByTestId('feed-section-needs-you')).getByRole('button', { name: 'Retry start' })).toBeInTheDocument();
    fireEvent.click(topBar());
    expect(within(screen.getByTestId('needs-you-panel')).getByRole('button', { name: 'Retry start' })).toBeInTheDocument();
  });

  it('Home has one button for a row, and the menu of the top bar has them all (PAN-8034)', async () => {
    show(<><NeedsYouIndicator /><HomePage /></>);
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 5'));
    const row = screen.getAllByTestId('home-needs-you-row').find((card) => card.getAttribute('data-needs-you-key') === 'issue:PAN-2')!;
    expect(within(row).getAllByRole('button').map((button) => button.textContent)).toEqual(['Open conversation']);
    expect(row).toHaveTextContent(/\d+d ago/);

    fireEvent.click(topBar());
    const panel = screen.getByTestId('needs-you-panel');
    expect(within(panel).getByRole('button', { name: 'Open conversation' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Start agent' })).toBeInTheDocument();
  });

  it('takes an answered question away at once, and shows the second one', async () => {
    show(<><NeedsYouIndicator /><ActivityFeed selectedProjectKey={null} /></>);
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 5'));
    act(() => useAskUserQuestionUiStore.getState().markAnswered('tu-a'));
    expect(topBar()).toHaveTextContent('Needs you · 4');
    expect(screen.getByTestId('feed-section-needs-you')).not.toHaveTextContent('a asks what?');
    expect(screen.getByTestId('feed-section-needs-you')).toHaveTextContent('b asks what?');
    act(() => useAskUserQuestionUiStore.getState().markAnswered('tu-b'));
    expect(topBar()).toHaveTextContent('Needs you · 3');
  });

  it('takes a dismissed question out of the number and the list, and keeps it where it is found again', async () => {
    show(<><NeedsYouIndicator /><ActivityFeed selectedProjectKey={null} /></>);
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 5'));
    act(() => { for (const id of ['a', 'b']) useAskUserQuestionUiStore.getState().markDismissed(id); });
    expect(topBar()).toHaveTextContent('Needs you · 3');
    expect(screen.getByTestId('feed-section-needs-you').querySelectorAll('ul > li')).toHaveLength(3);
    expect(screen.getByRole('region', { name: 'Closed without an answer' })).toHaveTextContent('a asks what?');
  });

  it("takes a question asked in passing away when its own feed no longer has it, before the server's next list", async () => {
    show(<NeedsYouIndicator />);
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 5'));
    questions = [];
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    await act(() => client.invalidateQueries({ queryKey: AGENT_QUESTIONS_QUERY_KEY }));
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 4'));
  });

  it('leaves out a plan warning that this browser dismissed, which the server cannot know', async () => {
    const alert = { id: 'plan-usage-near:claude:weekly:none', source: 'agent', label: 'Claude weekly at 84%', kinds: ['planUsageAlert'], since: '', blocking: false, planUsageAlert: { provider: 'claude', providerName: 'Claude', window: {} } };
    served = [...LIST, { key: `decision:${alert.id}`, kind: 'decision', title: alert.label, ask: '', decision: alert } as unknown as NeedsYouListItem];
    show(<NeedsYouIndicator />);
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 6'));
    act(() => dismissPlanUsageAlert(alert.id));
    expect(topBar()).toHaveTextContent('Needs you · 5');
    localStorage.clear();
  });

  it('does not ask for the list in a hidden tab, and builds it itself against an older server', async () => {
    setTabHidden(true);
    show(<NeedsYouIndicator />);
    // Its own feeds: the two questions of PAN-1, and the question asked in passing.
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 3'));
    expect(requested.filter((url) => url.startsWith('/api/needs-you/feeds')).every((url) => !url.includes('list=1'))).toBe(true);
    cleanup();

    setTabHidden(false);
    served = undefined;
    show(<NeedsYouIndicator />);
    await waitFor(() => expect(requested.some((url) => url.includes('list=1'))).toBe(true));
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 3'));
  });

  it('counts the Activity rows on every page, also while the event stream is down', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      useConnectionState.setState({ streamLive: false });
      show(<NeedsYouIndicator />);
      await act(() => vi.advanceTimersByTimeAsync(STREAM_DOWN_MS - 1_000));
      expect(requested).not.toContain('/api/activity/feed');
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      // Two questions about PAN-1, one asked in passing, and the review that reached no agent.
      await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 4'));
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a question that the last list cannot know, because it is older', () => {
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const newQuestion = () => { pendingRows = [{ ...pendingRow('late'), issueId: null }]; served = [{ key: 'conversation:late', kind: 'pending-input', title: 'Chat late', ask: 'late asks what?', subjects: [{ ...waits('late'), issueId: undefined }] } as unknown as NeedsYouListItem]; };

    it('stays on the phone when the event stream comes back, and is never called answered', async () => {
      show(<><NeedsYouIndicator /><MobileNeedsYou subjectId="late" /></>);
      await wait(100);
      expect(topBar()).toHaveTextContent('Needs you · 5');
      act(() => useConnectionState.setState({ streamLive: false, liveSnapshot: true }));
      newQuestion();
      await wait(6_000);
      expect(screen.getByText('late asks what?')).toBeInTheDocument();

      feedsTake = 1_500;
      act(() => useConnectionState.setState({ streamLive: true }));
      for (const ms of [200, 1_000, 1_000]) {
        await wait(ms);
        expect(screen.getByText('late asks what?')).toBeInTheDocument();
        expect(screen.queryByText('This question was already answered.')).toBeNull();
      }
    });

    it.each([
      ['the event stream', (off: boolean) => useConnectionState.setState({ streamLive: !off })],
      ['the view of the tab', (off: boolean) => setTabHidden(off)],
    ])('is not hidden by a read that began before a short break of %s (PAN-7318)', async (_name, setBreak) => {
      feedsTake = 1_500;
      show(<NeedsYouIndicator />);
      await wait(500);
      // The break falls within the first read, whose answer does not know the new question.
      act(() => setBreak(true));
      await wait(100);
      act(() => useDashboardStore.setState({ agentsById: { 'agent-pan-9': { id: 'agent-pan-9', issueId: 'PAN-9', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: { toolUseId: 'tu-9', askedAt: '', questions: [{ question: 'Nine?', options: [] }] } } } as never }));
      act(() => setBreak(false));
      // The first answer would come at 1.5 s, the next one not before 2.1 s.
      await wait(1_100);
      fireEvent.click(topBar());
      expect(screen.getByTestId('needs-you-panel')).toHaveTextContent('PAN-9');
      await wait(1_500);
      expect(requested.filter((url) => url.startsWith('/api/needs-you/feeds?')).length).toBeGreaterThanOrEqual(2);
      expect(topBar()).toHaveTextContent('Needs you · 5');
    });

    it('is counted as soon as a hidden tab is shown', async () => {
      show(<NeedsYouIndicator />);
      await wait(100);
      expect(topBar()).toHaveTextContent('Needs you · 5');
      act(() => setTabHidden(true));
      // Nobody tells a hidden tab about the list, but an agent's own news reaches it.
      act(() => useDashboardStore.setState({ agentsById: { 'agent-pan-9': { id: 'agent-pan-9', issueId: 'PAN-9', status: 'running', pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: { toolUseId: 'tu-9', askedAt: '', questions: [{ question: 'Nine?', options: [] }] } } } as never }));
      feedsTake = 1_500;
      act(() => setTabHidden(false));
      await wait(200);
      fireEvent.click(topBar());
      expect(screen.getByTestId('needs-you-panel')).toHaveTextContent('PAN-9');
    });

    it('is not called answered on the phone while its own feed still has it', async () => {
      show(<MobileNeedsYou subjectId="late" />);
      await wait(100);
      newQuestion();
      served = LIST;
      act(() => useConnectionState.setState({ liveSnapshot: true }));
      await act(() => client.invalidateQueries({ queryKey: ['conv-ask-user-question'] }));
      await wait(200);
      expect(screen.queryByText('This question was already answered.')).toBeNull();
    });
  });

  it('keeps a failed start when the agent of the same issue no longer waits', async () => {
    const row = { ...LIST[2]!.row!, key: 'issue:PAN-1', issueId: 'PAN-1', stage: 'could-not-start', summary: 'The work agent could not start.', alertId: 'final-failure:agent-start:PAN-1' };
    const agent = { ...waits('agent-pan-1'), source: 'agent' };
    served = [{ key: 'issue:PAN-1', kind: 'pending-input', title: 'PAN-1', ask: 'What?', issueId: 'PAN-1', subjects: [agent], row } as unknown as NeedsYouListItem];
    show(<ActivityFeed selectedProjectKey={null} />);
    expect(await screen.findByTestId('needs-you-row-agent-pan-1')).toBeInTheDocument();
    act(() => useDashboardStore.setState({ agentsById: { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running' } } as never }));
    expect(screen.getByTestId('needs-you-row-PAN-1')).toHaveTextContent('The work agent could not start.');
  });

  it('shows the other reason and its buttons beside a question, on the board and in Activity', async () => {
    const row = { ...LIST[2]!.row!, key: 'issue:PAN-1', issueId: 'PAN-1' };
    served = [{ ...LIST[0]!, ask: 'a asks what?', subjects: [LIST[0]!.subjects![0]!], row } as NeedsYouListItem];
    show(<><NeedsYouIndicator /><NeedsYouStrip onOpenIssue={() => {}} /><ActivityFeed selectedProjectKey={null} /></>);
    await waitFor(() => expect(topBar()).toHaveTextContent('Needs you · 1'));
    for (const surface of [screen.getByTestId('needs-you-strip-row'), screen.getByTestId('needs-you-row-a')]) {
      expect(surface).toHaveTextContent('a asks what?');
      expect(surface).toHaveTextContent('The review reached no agent.');
      expect(within(surface).getByRole('button', { name: 'Start agent' })).toBeInTheDocument();
    }
  });

  it("lists other machines apart on the phone, so that its number is this machine's", async () => {
    show(<MobileNeedsYou subjectId={null} />);
    expect(await screen.findByTestId('mobile-needs-you-count')).toHaveTextContent('4 on this machine');
    expect(screen.getByRole('heading', { name: 'On other machines · 1' })).toBeInTheDocument();
    expect(document.querySelectorAll('[data-needs-you-key]')).toHaveLength(4);
    expect(document.querySelector('[data-needs-you-key="issue:PAN-2"]')).toHaveTextContent('The review reached no agent.');
  });
});
