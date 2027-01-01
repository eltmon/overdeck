/** PAN-8026 (WI-1) — the one question card. */
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedIssueRow } from '@overdeck/contracts';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { OFFLINE_ACTION_REASON, useConnectionState } from '../../../lib/connectionState';
import { useLoopPopupHold } from '../../../lib/loop/loopPopupHold';
import { useAnswerDrafts } from '../../../lib/needsYou/answerDrafts';
import { useAnswerErrors } from '../../../lib/needsYou/answerErrors';
import type { NeedsYouItem } from '../../../lib/selectors/needsYou';
import type { PendingInputSubject } from '../../../lib/store';
import { DialogProvider } from '../../DialogProvider';
import { QuestionCard } from '../QuestionCard';

vi.mock('../../../lib/useDecisions', () => ({ useDecisions: () => [] }));
vi.mock('../../../App/api', () => ({ respondToChannelPermission: vi.fn(async () => {}) }));
vi.mock('../../../lib/refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

const SINCE = '2026-12-29T10:00:00.000Z';

function subject(over: Partial<PendingInputSubject> = {}): PendingInputSubject {
  return { agentId: 'agent-pan-1', source: 'agent', issueId: 'PAN-1', kinds: [], permissionRequestIds: [], since: SINCE, ...over };
}

const asks = (agentId: string, question: string, over: Partial<PendingInputSubject> = {}) => subject({
  agentId,
  kinds: ['askUserQuestion'],
  pendingAskUserQuestion: { toolUseId: `tool-${agentId}`, askedAt: SINCE, questions: [{ question, options: [{ label: 'Left', description: 'The old way' }, { label: 'Right' }] }] },
  ...over,
});

const plan = (agentId = 'agent-plan') => subject({ agentId, kinds: ['exitPlanMode'], pendingProposedPlan: { toolUseId: `plan-${agentId}`, askedAt: SINCE, plan: '# Plan' } });

function item(subjects: PendingInputSubject[], over: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return { key: 'issue:PAN-1', kind: 'pending-input', title: 'PAN-1', ask: 'Waiting on you', issueId: 'PAN-1', open: vi.fn(), subjects, subject: subjects[0], ...over };
}

function show(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}

function stubFetch(reply: (url: string) => Response = () => Response.json({ success: true, deliveryOk: true })) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => reply(String(input)));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof stubFetch>) => fetchMock.mock.calls
  .filter(([, init]) => init?.method === 'POST')
  .map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init!.body)) as unknown }));

const held = () => Object.keys(useLoopPopupHold.getState().held).sort();

beforeEach(() => {
  useConnectionState.setState({ serverReachable: true, streamLive: true, liveSnapshot: true, hasSnapshot: true, restarting: false, sessionAuthFailed: false });
  useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set(), resolvedPlanToolUseIds: new Set(), reopenId: null });
  useAnswerDrafts.setState({ questions: {}, plans: {} });
  useAnswerErrors.setState({ errors: {} });
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('QuestionCard', () => {
  it('quotes a question with its choices, sends the choice with the id of that question, and holds its popup', async () => {
    const fetchMock = stubFetch();
    const { unmount } = show(<QuestionCard item={item([asks('agent-a', 'Which way?')])} />);
    expect(screen.getByText('Which way?')).toBeInTheDocument();
    expect(screen.getByText('The old way')).toBeInTheDocument();
    expect(held()).toEqual(['agent-a']);

    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Right/ }));
    fireEvent.click(send);
    await waitFor(() => expect(posts(fetchMock)).toEqual([{ url: '/api/agents/agent-a/answer-question', body: { answers: ['Right'], toolUseId: 'tool-agent-a' } }]));

    unmount();
    expect(held()).toEqual([]);
  });

  it('typed text wins over a choice, and the context stands under the question', async () => {
    const fetchMock = stubFetch();
    const asker = asks('agent-a', 'Which way?');
    asker.pendingAskUserQuestion = { ...asker.pendingAskUserQuestion!, questions: [{ ...asker.pendingAskUserQuestion!.questions[0]!, context: '- tried A\n- tried B' }] };
    show(<QuestionCard item={item([asker])} />);
    expect(screen.getByText(/tried B/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Left/ }));
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Straight on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posts(fetchMock)[0]?.body).toMatchObject({ answers: ['Straight on'] }));
  });

  it('an answer that did not arrive comes back with its reason, its choice and its text', async () => {
    stubFetch(() => Response.json({ success: true, deliveryOk: false, failure: 'pane gone' }));
    const asking = item([asks('agent-a', 'Which way?')]);
    // The list takes an answered question out at once and puts it back after a failure.
    function List() {
      const answered = useAskUserQuestionUiStore((s) => s.answeredToolUseIds.has('tool-agent-a'));
      return answered ? <p>Nothing waits</p> : <QuestionCard item={asking} />;
    }
    show(<List />);
    fireEvent.click(screen.getByRole('button', { name: /Left/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByText('Nothing waits')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Your answer did not arrive: pane gone');
    expect(screen.getByRole('button', { name: /Left/ })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Straight on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toHaveValue('Straight on');
  });

  it('shows everyone who asks, by name, each with its own answer', async () => {
    const fetchMock = stubFetch();
    show(<QuestionCard item={item([asks('agent-a', 'Which way?'), asks('conv-b', 'How far?', { source: 'conversation', conversationTitle: 'The map' })])} />);
    expect(screen.getByText('2 questions')).toBeInTheDocument();
    const [first, second] = screen.getAllByTestId('question-card-subject');
    expect(within(first!).getByText('agent-a')).toBeInTheDocument();
    expect(within(second!).getByText('The map')).toBeInTheDocument();
    expect(held()).toEqual(['agent-a', 'conv-b']);

    fireEvent.click(within(second!).getByRole('button', { name: /Left/ }));
    fireEvent.click(within(second!).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(posts(fetchMock)).toEqual([{ url: '/api/conversations/conv-b/message', body: expect.objectContaining({ answersToolUseId: 'tool-conv-b' }) }]));
  });

  it('says once what else the issue needs, not once for each who asks', () => {
    const row = { key: 'issue:PAN-1', issueId: 'PAN-1', stage: 'started', summary: 'The start failed', at: SINCE, retry: 'agent-start' } as unknown as FeedIssueRow;
    show(<QuestionCard item={item([asks('agent-a', 'Which way?'), asks('agent-b', 'How far?')], { row })} />);
    expect(screen.getAllByText('The start failed')).toHaveLength(1);
  });

  it('"Read the plan" asks for the plan window without leaving the page', () => {
    window.history.replaceState(null, '', '/home');
    const onLeave = vi.fn();
    show(<QuestionCard item={item([plan()])} onLeave={onLeave} />);
    expect(held()).toEqual(['agent-plan']);
    fireEvent.click(screen.getByRole('button', { name: 'Read the plan' }));
    expect(useAskUserQuestionUiStore.getState().reopenId).toBe('agent-plan');
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/home');
  });

  it('answers one permission request in place', () => {
    show(<QuestionCard item={item([subject({ agentId: 'agent-p', kinds: ['permissionRequest'], permissionRequestIds: ['req-1'], permissionSummary: 'Run a shell command' })])} />);
    expect(screen.getByText('Run a shell command')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(held()).toEqual(['agent-p']);
  });

  it('a menu of an agent shows the end of its terminal and no text box', async () => {
    stubFetch((url) => Response.json(url.includes('/output') ? { output: 'Continue?\n❯ 1. Yes' } : {}));
    show(<QuestionCard item={item([subject({ kinds: ['paneQuestion'] })])} />);
    expect(await screen.findByText(/Continue\?/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(held()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Open the terminal' }));
    expect(window.location.pathname + window.location.search).toBe('/issues/PAN-1?tab=terminal&agent=agent-pan-1');
  });

  it('a prompt that only the terminal can answer offers only the terminal', () => {
    show(<QuestionCard item={item([asks('conv-b', 'Which way?', { source: 'conversation', permissionView: 'terminal' })])} />);
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Open the terminal']);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('a conversation without a quotable question takes a typed answer, and keeps the text when it is refused', async () => {
    const fetchMock = stubFetch(() => Response.json({ error: 'A menu is open' }, { status: 409 }));
    show(<QuestionCard item={item([subject({ agentId: 'conv-b', source: 'conversation', kinds: ['agentTurnEnded'] })], { ask: 'Answer the agent' })} />);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Go on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    // PAN-8037: answered from the send on, until it fails.
    const block = screen.getByTestId('question-card-subject');
    expect(block).toHaveAttribute('data-answered');
    expect(await screen.findByRole('alert')).toHaveTextContent('A menu is open');
    expect(block).not.toHaveAttribute('data-answered');
    expect(screen.getByLabelText('Your answer')).toHaveValue('Go on');
    expect(posts(fetchMock)).toEqual([{ url: '/api/conversations/conv-b/message', body: { message: 'Go on' } }]);

    stubFetch();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Sent.');
    expect(screen.getByLabelText('Your answer')).toHaveValue('');
    expect(block).toHaveAttribute('data-answered');
  });

  it('answers a request of the Flywheel', () => {
    const flywheel = { key: 'q8026', text: 'Which name?', label: 'Which name?', context: 'Which name should it get?', firstRaisedTick: 1, firstRaisedAt: SINCE };
    show(<QuestionCard item={item([], { key: 'flywheel:q8026', kind: 'flywheel', subjects: undefined, subject: undefined, flywheel })} />);
    expect(screen.getByLabelText('Your answer to the Flywheel')).toBeInTheDocument();
  });

  it('a decision that is answered elsewhere opens there', () => {
    const target = item([], { key: 'decision:x', kind: 'decision', subjects: undefined, subject: undefined, ask: 'Budget reached' });
    show(<QuestionCard item={target} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(target.open).toHaveBeenCalledTimes(1);
  });

  describe('an explicit request for a question', () => {
    const scrolled = vi.fn();
    beforeEach(() => {
      scrolled.mockClear();
      Element.prototype.scrollIntoView = scrolled;
    });

    it('scrolls to the card and focuses the first choice', () => {
      show(<QuestionCard item={item([asks('agent-a', 'Which way?'), asks('agent-b', 'How far?')])} />);
      act(() => useAskUserQuestionUiStore.getState().requestReopen('agent-b'));
      const second = screen.getAllByTestId('question-card-subject')[1]!;
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(within(second).getByRole('button', { name: /Left/ }));
    });

    it('reaches a card that mounts just after it, once', () => {
      act(() => useAskUserQuestionUiStore.getState().requestReopen('agent-a'));
      const { unmount } = show(<QuestionCard item={item([asks('agent-a', 'Which way?')])} />);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /Left/ }));
      unmount();
      show(<QuestionCard item={item([asks('agent-a', 'Which way?')])} />);
      expect(scrolled).toHaveBeenCalledTimes(1);
    });

    it('leaves a request that is old, or for somebody else, alone', () => {
      act(() => useAskUserQuestionUiStore.getState().requestReopen('agent-a'));
      act(() => useAskUserQuestionUiStore.setState({ reopenAt: Date.now() - 60_000 }));
      show(<QuestionCard item={item([asks('agent-a', 'Which way?')])} />);
      act(() => useAskUserQuestionUiStore.getState().requestReopen('agent-z'));
      expect(scrolled).not.toHaveBeenCalled();
    });
  });

  it('an unreachable server disables the answer and says why', () => {
    show(<QuestionCard item={item([asks('agent-a', 'Which way?')])} />);
    act(() => useConnectionState.setState({ serverReachable: false }));
    expect(screen.getByRole('button', { name: /Left/ })).toBeDisabled();
    expect(screen.getByText(OFFLINE_ACTION_REASON)).toBeInTheDocument();
  });
});
