/** PAN-6033, PAN-8034 — a Needs-you row has at most one button, and its answer field stands below it. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { agentRequestDecisions, INITIAL_READ_MODEL_STATE, type FeedIssueRow } from '@overdeck/contracts';
import { DialogProvider } from '../../../DialogProvider';
import { useDashboardStore, type PendingInputSubject } from '../../../../lib/store';
import { simpleNeedsYouCards, type SimpleNeedsYouCard } from '../../../../lib/simple/needsYouCards';
import type { SimpleIssueDerivation } from '../../../../lib/simple/derive';
import type { NeedsYouItem } from '../../../../lib/selectors/needsYou';
import { NeedsYouRow } from '../NeedsYouRow';
import { useAskUserQuestionUiStore } from '../../../../lib/askUserQuestionUiStore';
import { useLoopPopupHold } from '../../../../lib/loop/loopPopupHold';
import { useAnswerDrafts } from '../../../../lib/needsYou/answerDrafts';
import { useAgentRequestDialogStore } from '../../../../lib/agentRequestDialogStore';

const api = vi.hoisted(() => ({ respondToChannelPermission: vi.fn(async () => {}) }));
vi.mock('../../../../App/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../App/api')>()),
  respondToChannelPermission: api.respondToChannelPermission,
}));
vi.mock('../../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

function derivation(over: Partial<SimpleIssueDerivation> = {}): SimpleIssueDerivation {
  return {
    issue: { identifier: 'PAN-1', title: 'Wire up analytics' },
    display: { state: 'needs-you', title: 'Needs you', sentence: 'It needs you.', primaryAction: null },
    primaryAgent: { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work' },
    ...over,
  } as unknown as SimpleIssueDerivation;
}

function subject(over: Partial<PendingInputSubject> = {}): PendingInputSubject {
  return { agentId: 'agent-pan-1', source: 'agent', kinds: ['permission'], permissionRequestIds: ['req-1'], since: '2026-12-04T00:00:00Z', ...over };
}

function item(over: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return { key: 'issue:PAN-1', kind: 'pending-input', title: 'Wire up analytics', ask: 'Run npm install', open: vi.fn(), issueId: 'PAN-1', ...over };
}

const FLYWHEEL_REQUEST = {
  key: 'which name?', text: 'Which name?', label: 'Which name?', context: 'Which **name** should it get?', firstRaisedTick: 4, firstRaisedAt: '2026-12-27T18:35:00.000Z',
};

function card(over: Partial<SimpleNeedsYouCard> = {}): SimpleNeedsYouCard {
  return { item: item(), derivation: derivation(), card: 'item', title: 'Wire up analytics', ...over };
}

function renderRow(ui: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <DialogProvider>{ui}</DialogProvider>
    </QueryClientProvider>,
  );
}

/** Every button of the row but its title. */
const buttons = () => screen.getAllByRole('button').filter((button) => !button.className.includes('hover:underline'));

const ROW: FeedIssueRow = {
  kind: 'issue', key: 'issue:PAN-1', issueId: 'PAN-1', projectKey: 'overdeck', title: null, stage: 'needs-you', summary: 'The review reached no agent.', at: '2026-12-24T01:00:00Z',
  trail: [], needsYou: true, prNumber: null, retry: null, link: null, alertId: 'feedback-undelivered:PAN-1',
};
/** An issue row of the Activity feed, as Home gets it: the text and the buttons are its own. */
const activityCard = (over: Partial<FeedIssueRow>) => card({ derivation: undefined, item: item({ kind: 'issue', row: { ...ROW, ...over } }) });

const fetchMock = vi.fn(async (..._args: unknown[]) => Response.json({ ok: true }));

beforeEach(() => {
  useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set() });
  useAnswerDrafts.setState({ questions: {}, plans: {} });
  useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE, agentsById: { 'agent-pan-1': { id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', role: 'work' } } } as never);
  fetchMock.mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('NeedsYouRow', () => {
  it('a question row answers inline', async () => {
    const c = card({
      card: 'question',
      item: item({ subject: subject({ kinds: ['askUserQuestion'], permissionRequestIds: [], pendingAskUserQuestion: { toolUseId: 't', askedAt: '2026-12-04T00:00:00Z', questions: [{ question: 'Which project?', options: [] }] } }) }),
    });
    renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    expect(screen.getByText('Which project?')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'The main one' } });
    expect(screen.getByTestId('question-card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/agents/agent-pan-1/answer-question',
      expect.objectContaining({ body: JSON.stringify({ answers: ['The main one'], toolUseId: 't' }) }),
    ));
  });

  it('Enter does not send a second answer while the first is pending', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    const c = card({
      card: 'question',
      item: item({ subject: subject({ kinds: ['askUserQuestion'], permissionRequestIds: [], pendingAskUserQuestion: { toolUseId: 't', askedAt: '2026-12-04T00:00:00Z', questions: [{ question: 'Which project?', options: [] }] } }) }),
    });
    renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    const input = screen.getByLabelText('Your answer');
    fireEvent.change(input, { target: { value: 'The main one' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled());
    fireEvent.keyDown(input, { key: 'Enter' });
    const answers = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/answer-question'));
    expect(answers).toHaveLength(1);
  });

  it('a conversation without an issue answers its question in the row too (PAN-8026)', () => {
    const pendingAskUserQuestion = { toolUseId: 'c', askedAt: '2026-12-04T00:00:00Z', questions: [{ question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }] }] };
    const c = card({ derivation: undefined, item: item({ key: 'conversation:conv-1', issueId: undefined, title: 'Plan the trip', subject: subject({ agentId: 'conv-1', source: 'conversation', kinds: ['askUserQuestion'], permissionRequestIds: [], pendingAskUserQuestion }) }) });
    renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Left/ })).toBeInTheDocument();
    expect(screen.getAllByText('Which way?')).toHaveLength(1);
  });

  it.each([['Allow once', 'allow'], ['Deny', 'deny']])('one permission request shows its command and is answered in the row: %s (PAN-8037)', async (label, behavior) => {
    const request = { requestId: 'req-1', agentId: 'agent-pan-1', toolName: 'Bash', description: 'Install and test', inputPreview: 'npm install\nnpm test', createdAt: '2026-12-04T00:00:00Z' };
    useDashboardStore.setState({ channelPermissionRequestsById: { 'req-1': request } } as never);
    const { unmount } = renderRow(<NeedsYouRow card={card({ item: item({ subject: subject() }) })} onOpenIssue={vi.fn()} />);
    expect(screen.getByText('Bash: Install and test')).toBeInTheDocument();
    // All of it: the second line is allowed, too.
    expect(screen.getByText(/npm install\s+npm test/)).toBeInTheDocument();
    expect(buttons().map((button) => button.textContent)).toEqual(['Allow once', 'Deny']);
    // The window for the same request stays closed while the row answers it.
    expect(useLoopPopupHold.getState().held).toEqual({ 'agent-pan-1': 1 });
    fireEvent.click(screen.getByRole('button', { name: label }));
    await waitFor(() => expect(api.respondToChannelPermission).toHaveBeenCalledExactlyOnceWith('agent-pan-1', 'req-1', behavior));
    unmount();
    expect(useLoopPopupHold.getState().held).toEqual({});
  });

  it('offers no Allow once for a terminal prompt or for two requests', () => {
    const { unmount } = renderRow(
      <NeedsYouRow card={card({ item: item({ subject: subject({ permissionView: 'terminal', permissionRequestIds: [] }) }) })} onOpenIssue={vi.fn()} />,
    );
    expect(screen.queryByRole('button', { name: 'Allow once' })).not.toBeInTheDocument();
    unmount();
    renderRow(<NeedsYouRow card={card({ item: item({ subject: subject({ permissionRequestIds: ['a', 'b'] }) }) })} onOpenIssue={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Allow once' })).not.toBeInTheDocument();
  });

  it('the stuck row recovers the primary agent', async () => {
    renderRow(<NeedsYouRow card={card({ card: 'stuck' })} onOpenIssue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Recover agent' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents/agent-pan-1/recover', expect.anything()));
  });

  it.each(['simple', 'advanced'] as const)('a Flywheel item shows its paragraph and sends an answer (%s, PAN-7710)', async (variant) => {
    const request = { ...FLYWHEEL_REQUEST, key: `which name? ${variant}` };
    const c = card({ derivation: undefined, item: item({ key: 'flywheel:which name?', kind: 'flywheel', issueId: undefined, flywheel: request }), title: 'Flywheel' });
    const { unmount } = renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    expect(screen.getByText('name').tagName).toBe('STRONG');
    fireEvent.change(screen.getByLabelText('Your answer to the Flywheel'), { target: { value: 'Overdeck' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Sent, the Flywheel answers in its next look');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/conversations/conv-flywheel/message');
    expect(JSON.parse(String(init.body))).toMatchObject({
      message: 'Operator answered your needs-you item:\n\nItem: Which name?\nAnswer: Overdeck',
      clientMessageId: expect.stringMatching(/^nya-\d+-[a-z0-9]+-0$/),
    });
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    unmount();

    // Answered on another surface: the next read brings the answer.
    const answered = { ...request, firstRaisedAt: '2026-12-27T20:00:00.000Z', answer: { text: 'From the phone', at: '2026-12-27T20:10:00.000Z' } };
    renderRow(<NeedsYouRow card={{ ...c, item: { ...c.item, flywheel: answered } }} onOpenIssue={vi.fn()} />);
    expect(screen.getByText('Your answer: From the phone')).toBeInTheDocument();
  });

  it('a Flywheel item of an older server is Open only and opens the item', () => {
    const open = vi.fn();
    const onOpenIssue = vi.fn();
    const c = card({ derivation: undefined, item: item({ key: 'flywheel:abc', kind: 'flywheel', issueId: undefined, open }), title: 'Accept the epic' });
    renderRow(<NeedsYouRow card={c} onOpenIssue={onOpenIssue} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Accept the epic', 'Open']);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(onOpenIssue).not.toHaveBeenCalled();
  });

  it.each(['simple', 'advanced'] as const)('the title is a link only when a click on it opens the issue (%s, PAN-8072)', (variant) => {
    const onOpenIssue = vi.fn();
    const first = renderRow(<NeedsYouRow card={card()} onOpenIssue={onOpenIssue} />);
    const link = screen.getByRole('link', { name: 'Wire up analytics' });
    expect(link).toHaveAttribute('href', '/issues/PAN-1');
    fireEvent.click(link);
    expect(onOpenIssue).toHaveBeenCalledExactlyOnceWith('PAN-1');
    first.unmount();

    // The Flywheel names an issue, but its request opens the Flywheel page.
    const open = vi.fn();
    const c = card({ derivation: undefined, item: item({ key: 'flywheel:abc', kind: 'flywheel', open }), title: 'Merge PAN-1' });
    renderRow(<NeedsYouRow card={c} onOpenIssue={onOpenIssue} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge PAN-1' }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: 'Merge PAN-1' })).toBeNull();
  });

  it('a Flywheel item with a target has the link in place of Open, and its title opens it', () => {
    const open = vi.fn();
    const c = card({ derivation: undefined, item: item({ key: 'flywheel:abc', kind: 'flywheel', issueId: undefined, open, target: 'https://linear.app/x/issue/MIN-1' }), title: 'Connect the docs' });
    renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    const link = screen.getByTestId('needs-you-row-target');
    expect(link).toHaveAttribute('href', 'https://linear.app/x/issue/MIN-1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveTextContent('Open linear.app');
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Connect the docs' }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each(['simple', 'advanced'] as const)('a sign-in in Overdeck\'s browser opens from the row itself (%s, PAN-7797)', (variant) => {
    const agentRequest = {
      id: 'sign-in:PAN-6604', kind: 'sign-in', browser: 'overdeck', agentId: 'agent-pan-6604', agentKind: 'agent', issueId: 'PAN-6604', expiresAt: '2026-12-29T00:00:00.000Z',
      signIns: [{ id: 'request-1', agentId: 'agent-pan-6604', agentKind: 'agent', site: 'Slack', reason: 'To create the Slack app', tabId: 'tab-1', url: null, why: 'It stays open for hours.' }],
    } as const;
    const decision = { id: agentRequest.id, source: 'agent', label: 'Sign in to Slack for PAN-6604', kinds: ['signInRequest'], since: '', blocking: true, agentRequest: { ...agentRequest, signIns: [...agentRequest.signIns] } } as const;
    const [c] = simpleNeedsYouCards([item({ key: `decision:${decision.id}`, kind: 'decision', title: decision.label, ask: 'To create the Slack app', issueId: 'PAN-6604', decision })], new Map());
    renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    expect(screen.getAllByText(/To create the Slack app/)).toHaveLength(1);
    expect(screen.getByText('Why there: It stays open for hours.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: "Open in Overdeck's browser" }));
    expect(useAgentRequestDialogStore.getState().requestId).toBe('sign-in:PAN-6604');
    useAgentRequestDialogStore.setState({ requestId: null });
  });

  it.each(['simple', 'advanced'] as const)('a sign-in in the own browser has one link and Done and Decline (%s, PAN-7838)', async (variant) => {
    const url = 'https://api.slack.com/apps?team=T1';
    const [decision] = agentRequestDecisions([{
      id: 'request-1', kind: 'sign-in', agentId: 'agent-pan-6604', agentKind: 'agent', issueId: 'PAN-6604', label: 'a', name: 'Slack', prompt: 'To create the Slack app', url,
      createdAt: '2026-12-28T00:00:00.000Z', expiresAt: '2026-12-29T00:00:00.000Z',
    }]);
    const [c] = simpleNeedsYouCards([item({ key: `decision:${decision!.id}`, kind: 'decision', title: decision!.label, ask: 'To create the Slack app', issueId: 'PAN-6604', decision })], new Map());
    const { container } = renderRow(<NeedsYouRow card={c!} onOpenIssue={vi.fn()} />);
    // The number of the issue is a link too (PAN-8072); the sign-in has one.
    const links = screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]);
    expect(links.filter(([, href]) => href !== '/issues/PAN-6604')).toEqual([['Open api.slack.com', url]]);
    expect(container.innerHTML).not.toContain('/m/browser');
    fetchMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agent-requests/request-1/sign-in', expect.objectContaining({ body: '{"outcome":"declined"}' })));
  });

  it.each([
    ['stuck', 'stuck', 'Recover agent', '/api/agents/agent-pan-1/recover'],
    ['changes requested', 'problems', 'Tell the agent to fix them', '/api/agents/agent-pan-1/tell'],
  ] as const)('%s: one button, and a press sends one request (PAN-8034)', async (_name, kind, label, url) => {
    renderRow(<NeedsYouRow card={card({ card: kind })} onOpenIssue={vi.fn()} />);
    expect(buttons().map((button) => button.textContent)).toEqual([label]);
    fireEvent.click(buttons()[0]!);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([called]) => called === url)).toHaveLength(1));
  });

  it('a planned issue has only Start work (PAN-8034)', () => {
    renderRow(<NeedsYouRow card={card({ card: 'start-work' })} onOpenIssue={vi.fn()} />);
    expect(buttons().map((button) => button.textContent)).toEqual(['Start work']);
  });

  it('a decision to look at has only Open, which opens it (PAN-8034)', () => {
    const open = vi.fn();
    renderRow(<NeedsYouRow card={card({ derivation: undefined, item: item({ kind: 'decision', open }) })} onOpenIssue={vi.fn()} />);
    expect(buttons().map((button) => button.textContent)).toEqual(['Open']);
    fireEvent.click(buttons()[0]!);
    expect(open).toHaveBeenCalledTimes(1);
  });

  describe('a row of the Activity feed has the first button that works (PAN-8034)', () => {
    const startable = { identifier: 'PAN-1', id: 'PAN-1', title: 'Wire up analytics', hasPlan: true, hasTasks: true, status: 'Todo', state: 'todo', project: { id: 'p1' } };
    const seed = (issue: object) => useDashboardStore.setState({ agentsById: {}, issuesRaw: [issue], derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'planned' } } } as never);
    const failedStart = { retry: 'agent-start', alertId: 'final-failure:agent-start:PAN-1' } as const;

    it.each([
      ['a start that failed', { ...failedStart }, 'Retry start'],
      ['a conversation to open', { link: '/conv/chat' }, 'Open conversation'],
      ['feedback without an agent', {}, 'Start agent'],
      ['a failed start before a conversation', { retry: 'agent-start', link: '/conv/chat' }, 'Retry start'],
      ['nothing of its own', { alertId: 'other:PAN-1' }, 'Open'],
    ] as Array<[string, Partial<FeedIssueRow>, string]>)('%s', (_name, over, label) => {
      seed(startable);
      renderRow(<NeedsYouRow card={activityCard(over)} onOpenIssue={vi.fn()} />);
      expect(buttons().map((button) => button.textContent)).toEqual([label]);
    });

    it('a start that cannot be tried again leaves Open', () => {
      useDashboardStore.setState({ agentsById: {}, issuesRaw: [], derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'merged' } } } as never);
      renderRow(<NeedsYouRow card={activityCard(failedStart)} onOpenIssue={vi.fn()} />);
      expect(buttons().map((button) => button.textContent)).toEqual(['Open']);
    });

    it('opens the conversation of the link', () => {
      seed(startable);
      renderRow(<NeedsYouRow card={activityCard({ link: '/conv/chat' })} onOpenIssue={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'Open conversation' }));
      expect(window.location.pathname).toBe('/conv/chat');
      window.history.pushState({}, '', '/');
    });
  });

  it('two agents that ask are answered in the one card, without a button for each (PAN-8034)', () => {
    const asks = (agentId: string) => subject({ agentId, source: 'conversation', kinds: ['askUserQuestion'], permissionRequestIds: [], pendingAskUserQuestion: { toolUseId: agentId, askedAt: '', questions: [{ question: `${agentId} asks?`, options: [] }] } });
    renderRow(<NeedsYouRow card={card({ item: item({ subject: asks('a'), subjects: [asks('a'), asks('b')] }) })} onOpenIssue={vi.fn()} />);
    expect(within(screen.getByTestId('question-card')).getByText('b asks?')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Question 1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
  });

  it('the answer field stands below the row, from the title to the right edge (PAN-8034)', () => {
    const c = card({ derivation: undefined, item: item({ key: 'flywheel:which name?', kind: 'flywheel', issueId: undefined, flywheel: FLYWHEEL_REQUEST }) });
    renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    const below = screen.getByTestId('home-needs-you-row').lastElementChild!;
    expect(below).toHaveClass('col-[2/-1]');
    expect(within(below as HTMLElement).getByLabelText('Your answer to the Flywheel')).toBeInTheDocument();
  });

  it('carries the item key, and how long the item waits', () => {
    const { unmount } = renderRow(<NeedsYouRow card={card()} onOpenIssue={vi.fn()} />);
    expect(screen.getByTestId('home-needs-you-row')).toHaveAttribute('data-needs-you-key', 'issue:PAN-1');
    unmount();
    renderRow(<NeedsYouRow card={card()} onOpenIssue={vi.fn()} waiting="8m ago" />);
    expect(screen.getByTestId('home-needs-you-row')).toHaveTextContent('8m ago');
  });
});

describe('NeedsYouRow with cards built by simpleNeedsYouCards (FR-7)', () => {
  const waiting = derivation({ display: { state: 'needs-you', title: 'Needs you', sentence: 'It needs you.', primaryAction: null, needsYouReason: 'question' } } as never);
  const byIdentifier = new Map([['pan-1', waiting]]);

  it('offers Allow once for an issue agent waiting on one Channels request', async () => {
    const [c] = simpleNeedsYouCards([item({ subject: subject() })], byIdentifier);
    expect(c.card).toBe('question');
    renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    expect(screen.queryByLabelText('Your answer')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(api.respondToChannelPermission).toHaveBeenCalledWith('agent-pan-1', 'req-1', 'allow'));
  });

  it('keeps the inline answer when an AskUserQuestion is also pending', () => {
    const pendingAskUserQuestion = { toolUseId: 't', askedAt: '2026-12-04T00:00:00Z', questions: [{ question: 'Which project?', options: [] }] };
    const [c] = simpleNeedsYouCards([item({ subject: subject({ kinds: ['askUserQuestion', 'permission'], pendingAskUserQuestion }) })], byIdentifier);
    renderRow(<NeedsYouRow card={c} onOpenIssue={vi.fn()} />);
    expect(screen.getByLabelText('Your answer')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow once' })).not.toBeInTheDocument();
  });

  it('a failed start says why and offers to start again (PAN-7978)', () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'planned', start: { phase: 'failed', step: 'work', at: '2026-12-29T12:00:00.000Z', reason: 'Overdeck restarted during the start.' } } } } as never);
    renderRow(<NeedsYouRow card={card({ card: 'start-work' })} onOpenIssue={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('The start failed: Overdeck restarted during the start. Start again.');
    expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
  });
});
