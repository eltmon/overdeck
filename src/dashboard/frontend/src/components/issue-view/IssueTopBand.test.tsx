/** PAN-8026 (WI-3) — the band at the top of an issue, through the real action registry. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { terminalHandle, type AgentQuestion } from '@overdeck/contracts';

import { AGENT_QUESTIONS_QUERY_KEY } from '../../lib/agentQuestions';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useConnectionState } from '../../lib/connectionState';
import { FLYWHEEL_STATUS_QUERY_KEY } from '../../lib/flywheelApi';
import { useNeedsYouPush } from '../../lib/needsYouPush';
import { useSentAnswerOf } from '../../lib/sentAnswerStore';
import { useDashboardStore } from '../../lib/store';
import type { AgentRequestRow } from '../../lib/useDecisions';
import type { Agent, BackendPane, Issue } from '../../types';
import { DialogProvider } from '../DialogProvider';
import { useFixFindingsPresses } from './fixFindingsPress';
import { IssueTopBand } from './IssueTopBand';

const AT = '2026-12-29T10:00:00.000Z';

function issue(over: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-pan-1', identifier: 'PAN-1', title: 'Test issue', status: 'In Progress', state: 'in_progress', priority: 2, labels: [],
    url: 'https://example.test/PAN-1', createdAt: AT, updatedAt: AT, project: { id: 'pan', name: 'Overdeck', color: '#fff' }, hasPlan: true, hasTasks: true, workspacePath: '/tmp/pan-1', ...over,
  };
}
function agent(over: Partial<Agent> = {}): Agent {
  return { id: 'agent-pan-1', issueId: 'PAN-1', runtime: 'claude-code', model: 'claude-opus-5', status: 'running', startedAt: AT, consecutiveFailures: 0, killCount: 0, role: 'work', ...over };
}
const asking = (over: Partial<Agent> = {}) => agent({
  hasPendingQuestion: true, pendingInputKinds: ['askUserQuestion'],
  pendingAskUserQuestion: { toolUseId: 'tool-1', askedAt: AT, questions: [{ question: 'Which storage path?', options: [{ label: 'Left' }, { label: 'Right' }] }] },
  ...over,
} as Partial<Agent>);

interface Scene { issue?: Partial<Issue>; agents?: Agent[]; derived?: Record<string, unknown> | null; panes?: BackendPane[]; pickup?: Record<string, boolean>; constraint?: unknown; condition?: string; questions?: Partial<AgentQuestion>[]; others?: Record<string, unknown>; sections?: unknown[]; flywheel?: string[]; previousRun?: boolean; requests?: AgentRequestRow[]; issueId?: string; pickupRead?: () => Promise<Response>; projectsRead?: () => Promise<Response>; activityRead?: () => Promise<Response>; keyHints?: boolean }

let calls: Array<{ url: string; body: unknown }> = [];
/** What the server answers to a POST; a promise holds the answer back. */
let answerPost: (url: string) => Response | Promise<Response> = () => Response.json({ success: true });
const openConversation = vi.fn();
const openOverview = vi.fn();

function show({ issue: over, agents = [], derived = {}, panes = [], pickup = {}, constraint, condition, questions = [], sections, others = {}, flywheel = [], previousRun = false, requests = [], issueId = 'PAN-1', pickupRead, projectsRead, activityRead, keyHints }: Scene) {
  const planned = over?.hasPlan ?? true;
  // What the Flywheel asks, as the last tick of its run says it.
  const lastTick = {
    tick: 4, pick: null, phase: 'watch', inFlight: [], at: AT, messageId: 'msg-4', needsYou: flywheel.join('; '),
    needsYouItems: flywheel.map((text) => ({ text, firstRaisedTick: 3, firstRaisedAt: AT, context: 'Say which way.' })),
  };
  const flywheelStatus = flywheel.length === 0 ? {}
    : previousRun ? { lastTick: null, previousRun: { conversation: { name: 'conv-flywheel', id: 7, createdAt: AT, endedAt: AT }, lastTick, stoppedCleanly: true } }
      : { lastTick };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/dashboard/session')) return Response.json({ csrfToken: 'test-csrf-token' });
    if (init?.method === 'POST') {
      calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return answerPost(url);
    }
    if (url.includes('/api/command-deck/activity/')) {
      if (activityRead) return activityRead();
      return Response.json({ sections: sections ?? agents.map(({ id, role, status }) => ({ type: role, sessionId: id, model: 'opus', status, startedAt: AT, ...(status === 'stopped' ? { presence: 'ended' } : {}) })) });
    }
    if (url.startsWith('/api/backlog/issue-state')) {
      if (pickupRead) return pickupRead();
      return Response.json({
        issueId: 'PAN-1', gate: 'auto', planning: null, inSequence: true, constraint, condition,
        state: { ready: true, planned, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto', ...pickup },
      });
    }
    if (url === '/api/registered-projects') return projectsRead ? projectsRead() : Response.json([]);
    if (url.endsWith('/costs')) return Response.json({ sessions: [] });
    if (url === '/api/agent-requests') return Response.json({ requests });
    if (url === '/api/questions') return Response.json({ questions, endedIds: [] });
    if (url === '/api/flywheel/status') return Response.json(flywheelStatus);
    if (url.includes('/planning-state')) return Response.json({ hasPlan: planned, hasTasks: planned, tasksCount: planned ? 2 : 0, planningComplete: planned });
    if (url.includes('/api/workspaces/')) return Response.json({ exists: true, issueId: 'PAN-1', path: '/tmp/pan-1' });
    if (url.includes('/has-session')) return Response.json({ lifecycle: { canResumeSession: false } });
    return Response.json({});
  }));
  useDashboardStore.setState({
    issuesRaw: [issue(over)],
    agentsById: Object.fromEntries(agents.map((entry) => [entry.id, entry])),
    derivedIssueStateByIssueId: derived ? { 'PAN-1': { issueId: 'PAN-1', state: 'working', ...derived }, ...others } : {},
    backendPanesById: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
    drawer: { issueId: null, tab: 'overview' },
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (questions.length > 0) client.setQueryData(AGENT_QUESTIONS_QUERY_KEY, { questions, endedIds: [] });
  if (requests.length > 0) client.setQueryData(['agent-requests'], requests);
  if (flywheel.length > 0) client.setQueryData(FLYWHEEL_STATUS_QUERY_KEY, flywheelStatus);
  render(
    <QueryClientProvider client={client}>
      <DialogProvider><IssueTopBand issueId={issueId} agents={agents} onOpenAgentConversation={openConversation} onOpenOverview={openOverview} keyHints={keyHints} /></DialogProvider>
    </QueryClientProvider>,
  );
  return within(screen.getByTestId('issue-top-band'));
}

const PR = { url: 'https://example.test/pull/7', number: 7, reviewState: 'approved', checks: 'green', mergeable: true };
const names = () => within(screen.getByTestId('issue-top-band')).queryAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent);
const posted = (path: string) => calls.filter(({ url }) => url === path);

beforeEach(() => {
  calls = [];
  answerPost = () => Response.json({ success: true });
  useFixFindingsPresses.setState({ byAgent: {} });
  useNeedsYouPush.setState({ firstAnswers: null });
  openConversation.mockReset();
  openOverview.mockReset();
  useConnectionState.setState({ serverReachable: true, streamLive: true, liveSnapshot: true, hasSnapshot: true, restarting: false, sessionAuthFailed: false });
  useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set(), resolvedPlanToolUseIds: new Set(), dismissedSubjectIds: new Set(), dismissedPlanSubjectIds: new Set(), answersOnTheWay: new Set(), reopenId: null });
});
afterEach(() => vi.unstubAllGlobals());

describe('IssueTopBand: the sentence', () => {
  it('shows the headline as a heading, what follows, and no button while an agent works', async () => {
    const band = show({ agents: [agent()], derived: { agentLive: true } });
    expect(band.getByRole('heading', { level: 3, name: 'An agent writes the code' })).toBeInTheDocument();
    expect(band.getByTestId('status-narrative-next')).toHaveTextContent('Nothing needs you.');
    await waitFor(() => expect(names()).toEqual([]));
  });

  it.each([['no state yet', null], ['a pull request nobody knows of yet', { state: 'backlog', prUnknown: true }]])('says that it is checking with %s, and offers nothing (PAN-7425)', async (_name, derived) => {
    const band = show({ issue: { hasPlan: false, status: 'Todo', state: 'todo' }, derived });
    expect(band.getByText('Checking where this issue stands.')).toBeInTheDocument();
    expect(band.queryByRole('heading')).toBeNull();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(names()).toEqual([]);
  });

  it('says that no tracker knows the ticket, when none does and the server has no state (PAN-8029)', async () => {
    const band = show({ issue: { hasPlan: false, status: 'Todo', state: 'todo' }, derived: null });
    expect(band.getByText('Checking where this issue stands.')).toBeInTheDocument();
    const answer = fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === '/api/issues/PAN-1' ? Response.json({ error: 'Issue not found' }, { status: 404 }) : answer(input, init))));
    act(() => useDashboardStore.setState({ issuesRaw: [] }));
    expect(await band.findByText('No tracker knows PAN-1, so Overdeck cannot say where it stands.')).toBeInTheDocument();
    expect(band.queryByText('Checking where this issue stands.')).toBeNull();
    expect(names()).toEqual([]);
  });

  it.each([
    ['is still read', () => new Promise<Response>(() => {}), 'Checking where this issue stands.'],
    ['failed', async () => new Response(null, { status: 500 }), 'Overdeck cannot say yet where this issue stands.'],
  ])('does not say that no tracker knows the ticket while the list of projects %s (PAN-8168)', async (_name, projectsRead, sentence) => {
    const band = show({ issue: { hasPlan: false, status: 'Todo', state: 'todo' }, derived: null, projectsRead });
    const answer = fetch;
    const recordRead = vi.fn(() => Response.json({ error: 'Issue not found' }, { status: 404 }));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (String(input) === '/api/issues/PAN-1' ? recordRead() : answer(input, init))));
    act(() => useDashboardStore.setState({ issuesRaw: [] }));
    await waitFor(() => expect(recordRead).toHaveBeenCalled());
    // The answer of the record goes through the page before the sentence is read.
    await act(async () => { await Promise.resolve(); });
    expect(await band.findByText(sentence)).toBeInTheDocument();
    expect(band.queryByText(/No tracker knows/)).toBeNull();
  });
});

describe('IssueTopBand: a question', () => {
  it('shows the card and no other button', async () => {
    const band = show({ agents: [asking()] });
    const card = await band.findByTestId('question-card');
    expect(within(card).getByText('Which storage path?')).toBeInTheDocument();
    expect(band.queryByRole('button', { name: /Open conversation|Recover agent|Let agent continue/ })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: /Right/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/answer-question')).toEqual([expect.objectContaining({ body: { answers: ['Right'], toolUseId: 'tool-1' } })]));
  });

  it('shows a question that only names the issue, with its title, and leaves the sentence alone (PAN-8089)', async () => {
    const band = show({
      agents: [agent()], derived: { agentLive: true },
      questions: [{ id: 'q-1', issueId: null, title: 'Which tier for PAN-1?', context: 'Two tiers fit.', status: 'open', askerLabel: 'Pricing', askerKind: 'conversation', askerId: 'conv-1', choices: [{ label: 'Small' }, { label: 'Large' }], createdAt: AT } as unknown as AgentQuestion],
    });
    expect(await band.findByText('Which tier for PAN-1?')).toBeInTheDocument();
    expect(band.getByRole('heading', { name: 'An agent writes the code' })).toBeInTheDocument();
    expect(band.getByTestId('status-narrative-next').textContent).not.toMatch(/question/i);
    expect(within(band.getByTestId('status-narrative-next')).getByText('Nothing needs you.')).toHaveClass('invisible');
  });

  it('still shows a question whose window was closed without an answer', async () => {
    useAskUserQuestionUiStore.setState({ dismissedSubjectIds: new Set(['agent-pan-1']) });
    const band = show({ agents: [asking()], derived: { agentLive: true, attention: 'needs-you' } });
    const card = await band.findByTestId('question-card');
    fireEvent.click(within(card).getByRole('button', { name: /Left/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/answer-question')).toHaveLength(1));
    await waitFor(() => expect(band.queryByTestId('question-card')).toBeNull());
  });

  it('shows one card for two agents of which one was put aside', async () => {
    useAskUserQuestionUiStore.setState({ dismissedSubjectIds: new Set(['agent-pan-1']) });
    const second = asking({ id: 'agent-pan-1-review', role: 'review', pendingAskUserQuestion: { toolUseId: 'tool-2', askedAt: AT, questions: [{ question: 'Which tests?', options: [{ label: 'All' }, { label: 'Some' }] }] } } as Partial<Agent>);
    const band = show({ agents: [asking(), second] });
    expect(await band.findAllByTestId('question-card')).toHaveLength(1);
    expect(band.getAllByTestId('question-card-subject').map((entry) => entry.getAttribute('data-subject-id')).sort()).toEqual(['agent-pan-1', 'agent-pan-1-review']);
  });

  it('says that the answer was sent until the new state arrives, and not before it has arrived', async () => {
    let arrive = (_: Response) => {};
    answerPost = () => new Promise((resolve) => { arrive = resolve; });
    const band = show({ agents: [asking()], derived: { agentLive: true, attention: 'needs-you' } });
    const card = await band.findByTestId('question-card');
    expect(band.getByText('Work waits until you answer.')).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: /Right/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Send' }));
    expect(await band.findByRole('heading', { name: 'Sending your answer…' })).toBeInTheDocument();
    const forBadge = renderHook(() => useSentAnswerOf('pan-1')).result; // the badge reads it (PAN-8027)
    expect(forBadge.current).toBe('sending');
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/answer-question')).toHaveLength(1));
    arrive(Response.json({ success: true }));
    expect(await band.findByRole('heading', { name: 'Your answer was sent' })).toBeInTheDocument();
    expect(band.queryByText('Work waits until you answer.')).toBeNull();
    expect(forBadge.current).toBe('sent');
    expect(names()).toEqual([]);

    // The agent drops its question first; the state of the issue follows later.
    act(() => useDashboardStore.setState({ agentsById: { 'agent-pan-1': agent() } } as never));
    expect(band.getByRole('heading', { name: 'Your answer was sent' })).toBeInTheDocument();
    act(() => useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', agentLive: true } } } as never));
    expect(band.getByRole('heading', { name: 'An agent writes the code' })).toBeInTheDocument();
    expect(forBadge.current).toBeNull();

    // The next question is a new one.
    act(() => useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working', agentLive: true, attention: 'needs-you' } } } as never));
    expect(band.getByRole('heading', { name: 'The agent has a question' })).toBeInTheDocument();
  });

  it('leaves the word of the state on the badge while another question waits after an answer (PAN-8027)', async () => {
    const band = show({
      agents: [asking()], derived: { agentLive: true, attention: 'needs-you' },
      questions: [{ id: 'q-1', issueId: 'PAN-1', title: 'Which tier?', context: 'Two tiers fit.', status: 'open', askerLabel: 'Pricing', askerKind: 'conversation', askerId: 'conv-1', choices: [{ label: 'Small' }, { label: 'Large' }], createdAt: AT } as unknown as AgentQuestion],
    });
    const card = (await band.findByText('Which storage path?')).closest<HTMLElement>('[data-testid="question-card"]')!;
    fireEvent.click(within(card).getByRole('button', { name: /Right/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Send' }));
    expect(await band.findByText('Another question is waiting for you.')).toBeInTheDocument();
    expect(renderHook(() => useSentAnswerOf('pan-1')).result.current).toBeNull();
  });

  it('brings the question back when the answer did not arrive', async () => {
    answerPost = () => Response.json({ error: 'The agent is gone.' }, { status: 502 });
    const band = show({ agents: [asking()], derived: { agentLive: true, attention: 'needs-you' } });
    const card = await band.findByTestId('question-card');
    fireEvent.click(within(card).getByRole('button', { name: /Right/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Send' }));
    expect(await band.findByRole('alert')).toHaveTextContent('The agent is gone.');
    expect(band.getByRole('heading', { name: 'The agent has a question' })).toBeInTheDocument();
  });

  it('PAN-7454: a live Herdr pane answers for an agent that is not recorded yet', async () => {
    const id = 'agent-pan-1-review';
    const band = show({
      derived: { state: 'in-review' },
      sections: [{ type: 'review', sessionId: id, model: 'opus', status: 'running', startedAt: AT, awaitingInput: true, awaitingInputPrompt: 'Which storage path?' }],
      panes: [{ id: 'w1:p2', agentId: id, issue: 'PAN-1', role: 'review', harness: 'claude-code', model: 'claude-opus-5', state: 'blocked', terminalId: terminalHandle('term_66390d8e1e6bbb2') }],
    });
    fireEvent.click(await band.findByRole('button', { name: 'Open conversation' }));
    expect(openConversation).toHaveBeenCalledWith(id);
  });
});

// PAN-8089: the button comes only from the state of the issue; cards stand below it.
describe('IssueTopBand: cards never decide the button', () => {
  const REQUEST = 'PAN-1 waits for a decision';
  const READY_ISSUE = { state: 'ready', pr: PR };
  const PLANNED = { issue: { status: 'Todo', state: 'todo' }, derived: { state: 'planned' } };
  const buttonOf = (key: string) => screen.queryByTestId(`issue-action-${key}`);
  const sentence = () => [screen.getByTestId('status-narrative').textContent, screen.getByTestId('status-narrative-next').textContent];

  it.each<[string, Scene, string]>([
    ['a planned issue', PLANNED, 'startAgent'],
    ['a ready issue', { derived: READY_ISSUE }, 'merge'],
  ])('keeps the button and the sentence of %s beside a request of the Flywheel', async (_name, scene, key) => {
    show(scene);
    await waitFor(() => expect(buttonOf(key)).toBeInTheDocument());
    const without = { emphasis: buttonOf(key)!.getAttribute('data-emphasis'), sentence: sentence() };
    cleanup();

    const band = show({ ...scene, flywheel: [REQUEST] });
    expect(await band.findByTestId('question-card')).toHaveTextContent('The Flywheel asks');
    await waitFor(() => expect(buttonOf(key)).toHaveAttribute('data-emphasis', without.emphasis));
    expect(sentence()).toEqual(without.sentence);
  });

  it('keeps the text of "Nothing needs you." in its place above a card, without showing it', async () => {
    const band = show({ derived: { state: 'in-review', pr: PR }, flywheel: [REQUEST] });
    await band.findByTestId('question-card');
    expect(band.getByTestId('status-narrative-next').textContent).toBe('Nothing needs you.');
    const phrase = within(band.getByTestId('status-narrative-next')).getByText('Nothing needs you.');
    expect(phrase).toHaveClass('invisible');
    expect(phrase).toHaveAttribute('aria-hidden', 'true');
  });

  it('says that the agent has a question, with the step of the issue outlined beside it', async () => {
    const band = show({ agents: [asking()], derived: READY_ISSUE });
    await band.findByTestId('question-card');
    expect(band.getByRole('heading', { name: 'The agent has a question' })).not.toHaveClass('text-state-needs-you');
    expect(band.getByTestId('status-narrative-next')).toHaveTextContent('Work waits until you answer.');
    await waitFor(() => expect(buttonOf('merge')).toHaveAttribute('data-emphasis', 'outline'));
    expect(band.queryByRole('button', { name: /Open conversation|Recover agent|Let agent continue|Restart agent/ })).toBeNull();
  });

  it('offers nothing that acts on the agent beside its question', async () => {
    const band = show({ agents: [asking()], derived: { state: 'changes-requested', pr: { ...PR, reviewState: 'changes-requested' } } });
    await band.findByTestId('question-card');
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(band.queryByRole('button', { name: /Tell the agent|Resume|Restart agent/ })).toBeNull();
  });

  const paused = () => agent({ id: 'agent-pan-1-review', role: 'review', paused: true });

  it('names a paused agent beside a question, without a button that lets it continue', async () => {
    const band = show({ agents: [asking(), paused()], derived: READY_ISSUE });
    await band.findByTestId('question-card');
    expect(band.getByText('agent-pan-1-review is paused.')).toBeInTheDocument();
    expect(band.queryByRole('button', { name: /continue/i })).toBeNull();
  });

  it('has no button for a paused agent while the list of Needs you is read', async () => {
    useNeedsYouPush.setState({ firstAnswers: { state: 'reading', reading: [], failed: [] } });
    const band = show({ agents: [asking(), paused()], derived: READY_ISSUE });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(band.getByText('agent-pan-1-review is paused.')).toBeInTheDocument();
    expect(band.queryByRole('button', { name: /continue|Merge|Open conversation/i })).toBeNull();
  });

  // An agent that waits without a card: it is known by its pane only.
  const waiting: Scene = {
    derived: { state: 'ready', pr: PR },
    sections: [{ type: 'review', sessionId: 'agent-pan-1-review', model: 'opus', status: 'running', startedAt: AT, awaitingInput: true, awaitingInputPrompt: 'Which storage path?' }],
    panes: [{ id: 'w1:p2', agentId: 'agent-pan-1-review', issue: 'PAN-1', role: 'review', harness: 'claude-code', model: 'claude-opus-5', state: 'blocked', terminalId: terminalHandle('term_66390d8e1e6bbb2') }],
  };

  it.each<[string, ReturnType<typeof useNeedsYouPush.getState>['firstAnswers']]>([
    ['is known', null], ['could not be read', { state: 'partial', reading: [], failed: ['the questions'] }],
  ])('shows "Open conversation" only after the list of Needs you %s', async (_name, after) => {
    useNeedsYouPush.setState({ firstAnswers: { state: 'reading', reading: [], failed: [] } });
    const band = show(waiting);
    // Merge stands there until the activity of the issue says that its agent waits.
    await waitFor(() => expect(names()).toEqual([]));

    act(() => useNeedsYouPush.setState({ firstAnswers: after }));
    expect(await band.findByRole('button', { name: 'Open conversation' })).toBeInTheDocument();
    expect(names()).toEqual(['Open conversation']);
  });

  it.each([
    'https://example.test/PAN-1', 'https://example.test/PAN-1#issuecomment-5',
  ])('has no link to the page of its own issue (%s)', async (target) => {
    const band = show({ ...PLANNED, flywheel: [`${REQUEST} <${target}>`] });
    const card = await band.findByTestId('question-card');
    expect(within(card).queryByRole('link', { name: /Open example.test/ })).toBeNull();
  });

  it.each([
    'https://example.test/pull/7', 'https://example.test/PAN-2',
  ])('keeps a link to another page (%s)', async (target) => {
    const band = show({ ...PLANNED, flywheel: [`${REQUEST} <${target}>`] });
    const card = await band.findByTestId('question-card');
    expect(within(card).getByRole('link', { name: /Open example.test/ })).toHaveAttribute('href', target);
  });
});

describe('IssueTopBand: a card stands on every issue that it names, and on no other (PAN-8033)', () => {
  const cardsOf = (issueId: string, scene: Scene) => {
    const band = show({ ...scene, issueId });
    const texts = band.queryAllByTestId('question-card').map((card) => card.textContent);
    cleanup();
    return texts;
  };

  it.each([['the last tick', false], ['the previous run, before the first tick of a new one (PAN-5666)', true]])('a request of the Flywheel from %s', (_name, previousRun) => {
    const scene = { flywheel: ['Merge PAN-1 after PAN-2'], previousRun };
    const shown = [expect.stringContaining('The Flywheel asks')];
    expect(cardsOf('PAN-1', scene)).toEqual(shown);
    expect(cardsOf('PAN-2', scene)).toEqual(shown);
    expect(cardsOf('PAN-9', scene)).toEqual([]);
  });

  it('a sign-in that an agent waits for', () => {
    const signIn: AgentRequestRow = {
      id: 'request-1', kind: 'sign-in', agentId: 'agent-pan-1', agentKind: 'agent', issueId: 'PAN-1', label: 'agent-pan-1 · PAN-1', name: 'Slack',
      prompt: 'To create the Slack app', tabId: 'tab-1', createdAt: AT, expiresAt: '2099-01-01T00:00:00.000Z',
    };
    expect(cardsOf('PAN-1', { requests: [signIn] })).toEqual([expect.stringMatching(/^Sign in to Slack for PAN-1.*To create the Slack app/)]);
    expect(cardsOf('PAN-2', { requests: [signIn] })).toEqual([]);
  });
});

describe('IssueTopBand: what holds the issue', () => {
  it('names a paused agent with its reason, and lets it continue', async () => {
    const band = show({ agents: [agent({ paused: true, pausedReason: 'Operator pause' })] });
    expect(band.getByText('agent-pan-1 is paused: Operator pause')).toBeInTheDocument();
    fireEvent.click(await band.findByRole('button', { name: 'Let agent continue' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/unpause')).toHaveLength(1));
  });

  it('gives a second paused agent its own button, for exactly that agent', async () => {
    const band = show({ agents: [agent({ paused: true }), agent({ id: 'agent-pan-1-review', role: 'review', paused: true })] });
    await waitFor(() => expect(names()).toEqual(['Let agent continue', 'Let agent-pan-1-review continue']));
    fireEvent.click(band.getByRole('button', { name: 'Let agent-pan-1-review continue' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1-review/unpause')).toHaveLength(1));
    expect(posted('/api/agents/agent-pan-1/unpause')).toEqual([]);
  });

  it('says why an agent is stuck, and recovers it', async () => {
    const band = show({ agents: [agent({ status: 'stuck' })], derived: { attention: 'api-error' } });
    expect(band.getByText('Provider API errors')).toBeInTheDocument();
    fireEvent.click(await band.findByRole('button', { name: 'Recover agent' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/recover')).toHaveLength(1));
  });

  it('recovers a stopped agent', async () => {
    const band = show({ agents: [agent({ status: 'stopped' })] });
    fireEvent.click(await band.findByRole('button', { name: 'Recover agent' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/recover')).toHaveLength(1));
  });

  it('opens the restart dialog for a stuck issue whose agent cannot be recovered', async () => {
    const band = show({ agents: [agent()], derived: { attention: 'stuck' } });
    fireEvent.click(await band.findByRole('button', { name: /Restart agent/ }));
    const dialog = await screen.findByRole('dialog', { name: /Restart agent/ });
    expect(within(dialog).getByText('Keep its memory')).toBeInTheDocument();
    expect(calls.filter(({ url }) => url.includes('restart'))).toEqual([]);
  });

  it('gives the reason of a merge blocker and opens its pull request', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const band = show({ agents: [agent()], derived: { state: 'in-review', pr: { ...PR, mergeable: false } } });
    expect(screen.getByTestId('issue-top-band')).toHaveTextContent(/conflict/i);
    const button = await band.findByTestId('issue-action-viewPr');
    fireEvent.click(button);
    await waitFor(() => expect(open).toHaveBeenCalledWith(PR.url, expect.anything(), expect.anything()));
    open.mockRestore();
  });

  it('tells a live agent to fix what the review found', async () => {
    const band = show({ agents: [agent()], derived: { state: 'changes-requested', pr: { ...PR, reviewState: 'changes-requested' } } });
    fireEvent.click(await band.findByRole('button', { name: 'Tell the agent to fix them' }));
    await waitFor(() => expect(posted('/api/agents/agent-pan-1/tell')).toEqual([expect.objectContaining({ body: { message: 'Please address the review findings and get this back to green.' } })]));
  });

  const FINDINGS = { state: 'changes-requested', pr: { ...PR, reviewState: 'changes-requested' }, times: { spans: [{ step: 'review', from: 1, to: 2 }, { step: 'build', from: 2 }] } };
  const TELL = '/api/agents/agent-pan-1/tell';
  const setDerived = (derived: Record<string, unknown>) => act(() => useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', ...derived } } } as never));

  it('sends the findings once for each review, and says that they were sent', async () => {
    const band = show({ agents: [agent()], derived: FINDINGS });
    const button = await band.findByRole('button', { name: 'Tell the agent to fix them' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await band.findByText('Sent to the agent')).toBeInTheDocument();
    expect(names()).toEqual([]);
    expect(posted(TELL)).toHaveLength(1);

    // The next review also finds problems: that is a new press.
    setDerived({ ...FINDINGS, times: { spans: [...FINDINGS.times.spans, { step: 'review', from: 3, to: 4 }, { step: 'build', from: 4 }] } });
    fireEvent.click(await band.findByRole('button', { name: 'Tell the agent to fix them' }));
    await waitFor(() => expect(posted(TELL)).toHaveLength(2));
  });

  it('forgets the press when the state has moved on', async () => {
    const band = show({ agents: [agent()], derived: FINDINGS });
    fireEvent.click(await band.findByRole('button', { name: 'Tell the agent to fix them' }));
    await band.findByText('Sent to the agent');
    setDerived({ state: 'in-review', pr: PR });
    expect(band.queryByText('Sent to the agent')).toBeNull();
    setDerived(FINDINGS);
    expect(await band.findByRole('button', { name: 'Tell the agent to fix them' })).toBeEnabled();
  });

  it('offers the button again when the message failed', async () => {
    answerPost = () => Response.json({ error: 'The agent is gone.' }, { status: 502 });
    const band = show({ agents: [agent()], derived: FINDINGS });
    fireEvent.click(await band.findByRole('button', { name: 'Tell the agent to fix them' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('The agent is gone.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(band.getByTestId('issue-band-fixFindings')).toBeEnabled());
    expect(band.queryByText('Sent to the agent')).toBeNull();
  });

  it('does not say that it was sent to an agent that has to be resumed first', async () => {
    answerPost = () => Response.json({ error: 'The agent has stopped.', lifecycle: { canResumeSession: true, agentId: 'agent-pan-1' } }, { status: 409 });
    const band = show({ agents: [agent()], derived: FINDINGS });
    fireEvent.click(await band.findByRole('button', { name: 'Tell the agent to fix them' }));
    await waitFor(() => expect(posted(TELL)).toHaveLength(1));
    await waitFor(() => expect(band.getByTestId('issue-band-fixFindings')).toBeEnabled());
    expect(band.queryByText('Sent to the agent')).toBeNull();
  });
});

describe('IssueTopBand: without the server (PAN-8033)', () => {
  beforeEach(() => useConnectionState.setState({ serverReachable: false }));
  const REASON = /Can't reach the Overdeck server/;

  it('does not recover an agent, and says why', async () => {
    show({ agents: [agent({ status: 'stopped' })] });
    const button = await screen.findByTestId('issue-band-recover');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', expect.stringMatching(REASON));
  });

  it('does not let a paused agent continue, and says why', async () => {
    show({ agents: [agent({ status: 'stopped', paused: true })] });
    const button = await screen.findByTestId('issue-band-continue');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', expect.stringMatching(REASON));
  });

  it('does not unpark an issue, and says why', async () => {
    show({ derived: { state: 'parked' }, pickup: { parked: true } });
    const button = await screen.findByTestId('issue-next-unpark');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', expect.stringMatching(REASON));
  });
});

describe('IssueTopBand: the next step', () => {
  it('asks before it merges, and merges nothing before the answer', async () => {
    const band = show({ derived: { state: 'ready', pr: PR } });
    await waitFor(() => expect(names()).toHaveLength(1));
    fireEvent.click(band.getByTestId('issue-action-merge'));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(calls.filter(({ url }) => url.includes('merge'))).toEqual([]);
  });

  it('plans an issue without a plan', async () => {
    const band = show({ issue: { hasPlan: false, hasTasks: false, status: 'Todo', state: 'todo', workspacePath: undefined }, derived: { state: 'backlog' }, pickup: { planned: false, released: false } });
    expect(await band.findByTestId('issue-action-plan')).toHaveTextContent('Plan and start…');
    expect(names()).toHaveLength(1);
  });

  it('releases a planned issue, and shows that one button only', async () => {
    const band = show({ issue: { status: 'Todo', state: 'todo' }, derived: { state: 'planned' }, pickup: { released: false } });
    const release = await band.findByTestId('issue-next-release');
    expect(names()).toEqual(['Release for pickup']);
    fireEvent.click(release);
    await waitFor(() => expect(posted('/api/backlog/sequence/labels')).toEqual([expect.objectContaining({ body: { issueId: 'PAN-1', released: true } })]));
  });

  it('says what a planned issue waits for, with a way to the Overview (PAN-8032)', async () => {
    const band = show({
      issue: { status: 'Todo', state: 'todo' }, derived: { state: 'planned' }, constraint: { kind: 'blocked-by', blockers: ['PAN-2'] },
      others: { 'PAN-2': { issueId: 'PAN-2', state: 'working', agentLive: true } },
    });
    expect(await band.findByText('It waits for PAN-2 (Building).')).toBeInTheDocument();
    fireEvent.click(band.getByRole('button', { name: 'Why it waits' }));
    expect(openOverview).toHaveBeenCalledTimes(1);
  });

  it('names the objection of the planner before a wait, and no wait of an issue in flight (PAN-8032)', async () => {
    const constraint = { kind: 'zone-busy', zone: 'map', zoneTitle: 'Map drawing', holder: 'PAN-2' };
    const band = show({ issue: { status: 'Todo', state: 'todo' }, derived: { state: 'planned' }, pickup: { objection: true }, constraint });
    expect(await band.findByText('The planner objected to it and waits for your decision.')).toBeInTheDocument();
    expect(band.queryByText(/It waits for/)).toBeNull();
    cleanup();
    show({ agents: [agent()], derived: { agentLive: true }, constraint });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByTestId('issue-band-waits')).toBeNull();
  });

  it('lets a parked issue go on (PAN-8032)', async () => {
    const band = show({ issue: { status: 'Todo', state: 'todo' }, derived: { state: 'parked' }, pickup: { parked: true } });
    const unpark = band.getByTestId('issue-next-unpark');
    expect(names()).toEqual(['Unpark']);
    fireEvent.click(unpark);
    await waitFor(() => expect(posted('/api/backlog/sequence/labels')).toEqual([expect.objectContaining({ body: { issueId: 'PAN-1', parked: false } })]));
  });

  it('closes an issue that is out of date only after the question (PAN-8032)', async () => {
    const band = show({ issue: { status: 'Todo', state: 'todo' }, derived: { state: 'planned' }, condition: 'stale' });
    expect(await band.findByText('The sequencer thinks this issue is out of date.')).toBeInTheDocument();
    fireEvent.click(band.getByRole('button', { name: 'Close issue…' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(calls).toEqual([]);
    fireEvent.click(band.getByRole('button', { name: 'Close issue…' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Close the issue' }));
    await waitFor(() => expect(posted('/api/issues/PAN-1/close')).toHaveLength(1));
  });

  it('says that an issue blocks main, until it is merged (PAN-8032)', async () => {
    const text = 'Its pull request merges on its own, without waiting for a batch.';
    const band = show({ agents: [agent()], derived: { agentLive: true }, pickup: { blocksMain: true }, condition: 'stale' });
    expect(await band.findByText(text)).toBeInTheDocument();
    expect(band.queryByText(/out of date/)).toBeNull();
    cleanup();
    show({ derived: { state: 'merged', pr: { ...PR, merged: true } }, pickup: { blocksMain: true } });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByText(text)).toBeNull();
  });

  it('leaves the reason of a failed start to the line under the title (PAN-8025)', async () => {
    const band = show({ issue: { status: 'Todo', state: 'todo' }, derived: { state: 'planned', start: { phase: 'failed', step: 'work', reason: 'No space left on device', at: AT } } });
    await waitFor(() => expect(names()).toHaveLength(1));
    expect(band.queryByText(/No space left on device/)).toBeNull();
  });

  it('reopens a closed issue', async () => {
    const band = show({ issue: { status: 'Done', state: 'done' }, derived: { state: 'closed' } });
    expect(await band.findByTestId('issue-action-reopen')).toHaveAttribute('data-emphasis', 'outline');
    expect(names()).toHaveLength(1);
  });

  it('has no Actions menu of its own', async () => {
    show({ derived: { state: 'ready', pr: PR } });
    await waitFor(() => expect(names()).toHaveLength(1));
    expect(screen.queryByTestId('issue-action-overflow-button')).toBeNull();
  });
});

// PAN-8089: Start work never turns into "Release for pickup".
describe('IssueTopBand: the pickup state of a planned issue', () => {
  const PLANNED = { issue: { status: 'Todo', state: 'todo' }, derived: { state: 'planned' } };
  const unreleased = () => Response.json({
    issueId: 'PAN-1', gate: 'auto', planning: null, inSequence: true,
    state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, gate: 'auto' },
  });

  it('keeps the place of the button empty until the answer, then offers the release', async () => {
    let answer = (_: Response) => {};
    const band = show({ ...PLANNED, pickupRead: () => new Promise((resolve) => { answer = resolve; }) });
    await waitFor(() => expect(band.getByTestId('issue-band-button-place')).toBeInTheDocument());
    expect(band.getByTestId('issue-band-button-place')).toHaveClass('invisible', 'h-[28px]');
    expect(band.getByTestId('issue-band-button-place')).toHaveAttribute('aria-hidden', 'true');
    expect(names()).toEqual([]);

    await act(async () => answer(unreleased()));
    expect(await band.findByTestId('issue-next-release')).toBeInTheDocument();
    expect(names()).toEqual(['Release for pickup']);
    expect(band.queryByTestId('issue-band-button-place')).toBeNull();
  });

  describe('while the server is silent (PAN-8078)', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    it('shows Start work when the server never answers, and follows the next read, not a late answer', async () => {
      const answers: Array<(response: Response) => void> = [];
      const band = show({ ...PLANNED, pickupRead: () => new Promise((resolve) => { answers.push(resolve); }) });
      await wait(4_900);
      expect(band.getByTestId('issue-band-button-place')).toBeInTheDocument();
      expect(names()).toEqual([]);
      await wait(200);
      expect(band.getByTestId('issue-action-startAgent')).toHaveAttribute('data-emphasis', 'fill');
      expect(names()).toEqual(['Start work']);

      const asked = answers.length;
      answers.forEach((answer) => answer(unreleased()));
      await wait(1_000);
      expect(names()).toEqual(['Start work']);
      await wait(30_000);
      expect(answers.length).toBeGreaterThan(asked);
      answers.at(-1)!(unreleased());
      await wait(100);
      expect(names()).toEqual(['Release for pickup']);
    });

    it('follows an answer after 4 seconds, without Start work before it', async () => {
      const band = show({ ...PLANNED, pickupRead: () => new Promise((resolve) => { setTimeout(() => resolve(unreleased()), 4_000); }) });
      await wait(3_900);
      expect(names()).toEqual([]);
      await wait(200);
      expect(names()).toEqual(['Release for pickup']);
      await wait(2_000);
      expect(band.queryByTestId('issue-action-startAgent')).toBeNull();
    });
  });

  it('shows "Start work" after a failed read', async () => {
    const band = show({ ...PLANNED, pickupRead: async () => Response.json({ error: 'boom' }, { status: 500 }) });
    expect(await band.findByTestId('issue-action-startAgent')).toHaveAttribute('data-emphasis', 'fill');
    expect(names()).toEqual(['Start work']);
    expect(band.queryByTestId('issue-band-button-place')).toBeNull();
  });

  it('keeps no empty place for an issue that has a button without the pickup state', async () => {
    const band = show({ derived: { state: 'ready', pr: PR }, pickupRead: () => new Promise(() => {}) });
    await waitFor(() => expect(names()).toEqual(['Merge to main']));
    expect(band.queryByTestId('issue-band-button-place')).toBeNull();
  });
});

// PAN-8092: the list of sessions arrives late or not at all, and changes no button.
describe('IssueTopBand: the list of sessions (PAN-8092)', () => {
  const stopped = [agent({ status: 'stopped' })];
  const answered = () => Response.json({ sections: [{ type: 'work', sessionId: 'agent-pan-1', model: 'opus', status: 'stopped', presence: 'ended', startedAt: AT }] });
  const failed = () => Response.json({ error: 'boom' }, { status: 500 });

  describe.each<[string, Scene]>([
    ['a working issue', { derived: { state: 'working' } }],
    ['a planned issue', { issue: { status: 'Todo', state: 'todo' }, derived: { state: 'planned' } }],
    ['an issue in review', { issue: { state: 'in_review' }, derived: { state: 'in-review', pr: PR } }],
    ['an issue with requested changes', { issue: { state: 'in_review' }, derived: { state: 'changes-requested', pr: { ...PR, reviewState: 'changes-requested' } } }],
  ])('%s with a stopped work agent', (_name, scene) => {
    it.each([['its answer', answered], ['a 500', failed]])('offers Recover agent alone before and after %s', async (_after, response) => {
      let arrive = (_: Response) => {};
      const activityRead = vi.fn(() => new Promise<Response>((resolve) => { arrive = resolve; }));
      show({ ...scene, agents: stopped, activityRead });
      await waitFor(() => expect(names()).toEqual(['Recover agent']));
      await waitFor(() => expect(activityRead).toHaveBeenCalled());

      // The answer goes through the query and the page before the buttons are read.
      await act(async () => {
        arrive(response());
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      });
      expect(names()).toEqual(['Recover agent']);
    });
  });
});

describe('IssueTopBand: the keys of the drawer (PAN-8037)', () => {
  it.each([[true, 'Or type your own answer (R)'], [undefined, 'Or type your own answer']])('names the key of a reply only where the keys are: %s', async (keyHints, placeholder) => {
    const band = show({ agents: [asking()], keyHints });
    expect((await band.findByLabelText('Your answer')).getAttribute('placeholder')).toBe(placeholder);
  });

  it.each([['a plan', true, 'startAgent'], ['no plan', false, 'plan']])('S presses the next step of an issue with %s', async (_name, hasPlan, key) => {
    const band = show({ issue: { hasPlan, hasTasks: hasPlan, status: 'Todo', state: 'todo' }, derived: { state: hasPlan ? 'planned' : 'backlog' } });
    expect(await band.findByTestId(`issue-action-${key}`)).toHaveAttribute('data-key', 'start');
  });
});
