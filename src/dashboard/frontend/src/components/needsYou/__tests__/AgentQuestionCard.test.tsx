/** PAN-7201: the one card for a question an agent asked without stopping. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import type { AgentQuestion } from '../../../lib/agentQuestions';
import { acceptableQuestions } from '../../../lib/agentQuestions';
import { AcceptRecommendations, AgentQuestionAnswer, AgentQuestionCard } from '../AgentQuestionCard';

function question(overrides: Partial<AgentQuestion> = {}): AgentQuestion {
  return {
    id: 'q-00000001', askerKind: 'conversation', askerId: 'conv-flywheel', askerLabel: 'Flywheel', askerEnded: false, issueId: null,
    title: 'Merge PAN-12 before the release?', context: 'It is approved.',
    choices: [{ label: 'Wait', effect: 'It ships next week.' }, { label: 'Merge now', effect: 'It ships tonight.' }],
    recommended: 1, careful: false, link: null, allowFreeAnswer: true, askedAt: '2026-12-24T08:00:00.000Z', status: 'open', answer: null, lastError: null,
    ...overrides,
  };
}

let posts: Array<{ url: string; body: unknown }>;
let respond: () => Response;

beforeEach(() => {
  posts = [];
  respond = () => Response.json({});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init?.body)) });
    return respond();
  }));
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
const openCard = () => userEvent.click(screen.getByRole('button', { name: /Merge PAN-12/ }));

describe('AgentQuestionCard', () => {
  it('opens on a click, with the recommended choice first, and one click sends it', async () => {
    wrap(<AgentQuestionCard question={question()} />);
    expect(screen.queryByTestId('agent-question-choice')).toBeNull();
    await openCard();
    const choices = screen.getAllByTestId('agent-question-choice');
    expect(choices.map((c) => c.textContent)).toEqual(['Merge nowRecommendedIt ships tonight.', 'WaitIt ships next week.']);
    await userEvent.click(choices[0]);
    await waitFor(() => expect(posts).toEqual([{ url: '/api/questions/q-00000001/answer', body: { answer: 'Merge now' } }]));
  });

  it('keeps the dialog recommendation distinct from the selected answer and sends typed text only on request', async () => {
    const user = userEvent.setup();
    wrap(<AgentQuestionAnswer question={question({ careful: true })} inDialog />);
    const recommended = screen.getByRole('button', { name: /Recommended/ });
    const other = screen.getByRole('button', { name: /Wait/ });
    expect(recommended).toHaveAttribute('aria-pressed', 'false');
    await user.click(other);
    expect(other).toHaveAttribute('aria-pressed', 'true');
    expect(recommended).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    await user.type(screen.getByLabelText('Your answer'), 'Tomorrow');
    expect(posts).toEqual([]);
    await user.click(send);
    await waitFor(() => expect(posts).toEqual([{ url: '/api/questions/q-00000001/answer', body: { answer: 'Tomorrow' } }]));
  });

  it('asks for a second click on a careful question', async () => {
    wrap(<AgentQuestionCard question={question({ careful: true })} />);
    expect(screen.getByTestId('agent-question-card')).toHaveTextContent('Answer this one yourself');
    await openCard();
    await userEvent.click(screen.getAllByTestId('agent-question-choice')[0]);
    expect(posts).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm: Merge now' }));
    await waitFor(() => expect(posts).toHaveLength(1));
  });

  it('stays and says why when the answer could not be sent', async () => {
    respond = () => Response.json({ error: 'the terminal refused the message' }, { status: 502 });
    wrap(<AgentQuestionCard question={question()} />);
    await openCard();
    await userEvent.click(screen.getAllByTestId('agent-question-choice')[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent('Not sent: the terminal refused the message');
    expect(screen.getAllByTestId('agent-question-choice')[0]).toBeEnabled();
  });

  it('says on the closed card that the last answer was not sent', () => {
    wrap(<AgentQuestionCard question={question({ lastError: 'Not sent: the terminal refused the message' })} />);
    expect(screen.getByRole('button', { name: /Not sent: the terminal refused the message/ })).toBeInTheDocument();
  });

  it('does not claim "Not sent" when the dashboard did not answer', async () => {
    respond = () => { throw new TypeError('network'); };
    wrap(<AgentQuestionCard question={question()} />);
    await openCard();
    await userEvent.click(screen.getAllByTestId('agent-question-choice')[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent(/^The dashboard did not answer/);
  });

  it('leaves Escape and Tab in the text field to the dialog around it', async () => {
    const keys: string[] = [];
    wrap(<div onKeyDown={(event) => keys.push(event.key)}><AgentQuestionCard question={question()} /></div>);
    await openCard();
    await userEvent.type(screen.getByLabelText('Your answer'), 'j{Escape}');
    await userEvent.tab();
    expect(keys).toEqual(['Escape', 'Tab']);
  });

  it('sends a typed answer, and offers none when the question takes only its choices', async () => {
    const { unmount } = wrap(<AgentQuestionCard question={question()} />);
    await openCard();
    await userEvent.type(screen.getByLabelText('Your answer'), 'On Friday{Enter}');
    await waitFor(() => expect(posts[0]?.body).toEqual({ answer: 'On Friday' }));
    unmount();
    wrap(<AgentQuestionCard question={question({ allowFreeAnswer: false })} />);
    await openCard();
    expect(screen.queryByLabelText('Your answer')).toBeNull();
  });

  it('says Sent until the agent has read the answer, without choices', async () => {
    wrap(<AgentQuestionCard question={question({ status: 'sent', answer: 'Wait' })} />);
    await openCard();
    expect(screen.getByRole('status')).toHaveTextContent('Sent: Wait.');
    expect(screen.queryByTestId('agent-question-choice')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(posts[0]?.url).toBe('/api/questions/q-00000001/dismiss'));
  });

});

describe('a question whose asker has ended (PAN-8361)', () => {
  const agent = (overrides: Partial<AgentQuestion> = {}) => question({
    askerKind: 'agent', askerId: 'agent-pan-9', askerLabel: 'agent-pan-9', askerEnded: true, issueId: 'PAN-9', link: 'https://example.com/report', ...overrides,
  });
  const COMMENT = 'a comment on PAN-9, which others can read.';

  it.each<[string, AgentQuestion['answerRoute'], string | undefined]>([
    [`Your answer wakes it. If that fails, it becomes ${COMMENT}`, { wakes: true, issueId: 'PAN-9', flywheel: true }, 'PAN-9'],
    ['Your answer wakes it.', { wakes: true, issueId: null, flywheel: true }, undefined],
    [`Your answer becomes ${COMMENT}`, { wakes: false, issueId: 'PAN-9', flywheel: false }, 'PAN-9'],
    // What the list gives for an agent whose issue is merged, while the Flywheel runs.
    [`Your answer becomes ${COMMENT} The Flywheel gets it too.`, { wakes: false, issueId: 'PAN-9', flywheel: true }, 'PAN-9'],
    ['Your answer goes to the Flywheel.', { wakes: false, issueId: null, flywheel: true }, undefined],
  ])('says "%s" and sends one answer that names the issue it showed', async (place, answerRoute, commentOn) => {
    wrap(<AgentQuestionCard question={agent({ answerRoute })} />);
    expect(screen.getByTestId('agent-question-card')).toHaveTextContent('Agent ended · agent-pan-9');
    await openCard();
    expect(screen.getByText(`agent-pan-9 asked this and has ended. ${place}`)).toBeInTheDocument();
    expect(screen.getByText('It is approved.')).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://example.com/report');
    expect(screen.getByLabelText('Your answer')).toBeInTheDocument();
    await userEvent.click(screen.getAllByTestId('agent-question-choice')[0]);
    await waitFor(() => expect(posts).toEqual([{ url: '/api/questions/q-00000001/answer', body: { answer: 'Merge now', ...(commentOn ? { commentOn } : {}) } }]));
  });

  it.each<[string, AgentQuestion['answerRoute']]>([
    ['no place is left', { wakes: false, issueId: null, flywheel: false }],
    ['an older server names none', undefined],
  ])('takes no answer when %s, and can be dismissed', async (_name, answerRoute) => {
    wrap(<AgentQuestionCard question={question({ askerEnded: true, answerRoute })} />);
    expect(screen.getByTestId('agent-question-card')).toHaveTextContent('Conversation ended');
    await openCard();
    expect(screen.getByText('Flywheel asked this and has ended. Nobody can take an answer now.')).toBeInTheDocument();
    expect(screen.getByText('It is approved.')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-question-choice')).toBeNull();
    expect(screen.queryByLabelText('Your answer')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/questions/q-00000001/dismiss', body: {} }]));
  });

  it('says on the closed card why it is open again, and still takes a careful answer with two clicks', async () => {
    const lastError = 'agent-pan-9 ended before it read your answer: Wait. Answer again to send it on.';
    wrap(<AgentQuestionCard question={agent({ careful: true, lastError, answerRoute: { wakes: true, issueId: null, flywheel: false } })} />);
    const card = screen.getByTestId('agent-question-card');
    expect(card).toHaveTextContent(lastError);
    expect(card).toHaveTextContent('Answer this one yourself');
    await openCard();
    await userEvent.click(screen.getAllByTestId('agent-question-choice')[0]);
    expect(posts).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm: Merge now' }));
    await waitFor(() => expect(posts).toHaveLength(1));
  });

  it('does not promise that an ended agent will read an answer on its way', async () => {
    const { unmount } = wrap(<AgentQuestionCard question={agent({ status: 'sending', answer: 'Wait' })} />);
    expect(screen.getByTestId('agent-question-card')).toHaveTextContent('Sending…');
    await openCard();
    expect(screen.getByRole('status')).toHaveTextContent(/^Sending: Wait\.$/);
    unmount();
    wrap(<AgentQuestionCard question={agent({ status: 'sent', answer: 'Wait' })} />);
    await openCard();
    expect(screen.getByText('agent-pan-9 has ended, and it is not known whether it read your answer: Wait')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });
});

describe('a question from Codex\'s own tool (PAN-8359)', () => {
  const codex = (overrides: Partial<AgentQuestion> = {}) => question({
    source: 'codex', context: '', choices: [{ label: 'Merge now', effect: '' }, { label: 'Wait', effect: '' }], recommended: 0, ...overrides,
  });

  it('shows choices without a second line, and no empty paragraph', () => {
    wrap(<AgentQuestionCard question={codex()} startOpen />);
    const choices = screen.getAllByTestId('agent-question-choice');
    expect(choices.map((c) => c.textContent)).toEqual(['Merge nowRecommended', 'Wait']);
    expect(choices[1].children).toHaveLength(1);
    expect(document.querySelectorAll('[data-key-block] p')).toHaveLength(0);
  });

  it('shows the text field and Dismiss, and no empty group, when there are no choices', () => {
    wrap(<AgentQuestionCard question={codex({ choices: [], recommended: null })} startOpen />);
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByLabelText('Your answer')).toHaveAttribute('placeholder', 'Type your answer');
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('says that an answer starts a stopped conversation again, and sends one', async () => {
    wrap(<AgentQuestionCard question={codex({ answerResumes: true })} />);
    expect(screen.getByTestId('agent-question-card')).toHaveTextContent('Conversation stopped');
    await openCard();
    expect(screen.getByText('This conversation is stopped. Your answer starts it again.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Wait' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/questions/q-00000001/answer', body: { answer: 'Wait' } }]));
  });

  it('says none of this about a question from pan ask', () => {
    wrap(<AgentQuestionCard question={question()} startOpen />);
    expect(screen.queryByText(/is stopped/)).toBeNull();
    expect(screen.getByTestId('agent-question-card')).not.toHaveTextContent('Conversation stopped');
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  });

  it('dismisses only the one that was clicked', async () => {
    wrap(<><AgentQuestionCard question={codex()} startOpen /><AgentQuestionCard question={codex({ id: 'q-00000002', title: 'Which color?' })} startOpen /></>);
    const [, second] = screen.getAllByTestId('agent-question-card');
    await userEvent.click(within(second).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/questions/q-00000002/dismiss', body: {} }]));
    expect(screen.getAllByTestId('agent-question-card')).toHaveLength(2);
  });
});

describe('the mark of an answered question (PAN-8037)', () => {
  const block = () => document.querySelector('[data-key-block]')!;

  it('stands from the send on, and goes when the send fails, with the typed text kept', async () => {
    let reply = (_response: Response): void => {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { reply = resolve; })));
    wrap(<AgentQuestionCard question={question()} />);
    await openCard();
    expect(block()).not.toHaveAttribute('data-answered');
    await userEvent.type(screen.getByLabelText('Your answer'), 'On Friday{Enter}');
    expect(block()).toHaveAttribute('data-answered');
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    reply(Response.json({ error: 'the terminal refused the message' }, { status: 502 }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not sent: the terminal refused the message');
    await waitFor(() => expect(block()).not.toHaveAttribute('data-answered'));
    expect(screen.getByLabelText('Your answer')).toHaveValue('On Friday');
  });

  it('is on the closed card and then on its open answer, but not when the conversation has ended', async () => {
    const { unmount } = wrap(<AgentQuestionCard question={question({ status: 'sent', answer: 'Wait' })} />);
    const card = screen.getByTestId('agent-question-card');
    expect(card).toHaveAttribute('data-answered');
    await openCard();
    expect(card).not.toHaveAttribute('data-answered');
    expect(block()).toHaveAttribute('data-answered');
    unmount();
    wrap(<AgentQuestionCard question={question({ status: 'sent', answer: 'Wait', askerEnded: true })} />);
    expect(screen.getByTestId('agent-question-card')).not.toHaveAttribute('data-answered');
    await openCard();
    expect(block()).not.toHaveAttribute('data-answered');
  });
});

describe('Accept all recommendations', () => {
  const second = question({ id: 'q-00000002', title: 'Close PAN-13?', recommended: 0 });
  const careful = question({ id: 'q-00000003', title: 'Delete the old branch?', careful: true });

  it('lists what it will send, without the careful question, then sends exactly that', async () => {
    wrap(<AcceptRecommendations questions={[question(), second, careful]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Accept 2 recommendations' }));
    const list = screen.getByTestId('accept-recommendations-list');
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Merge PAN-12 before the release?Merge now', 'Close PAN-13?Wait']);
    expect(posts).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }));
    await waitFor(() => expect(posts).toEqual([
      { url: '/api/questions/q-00000001/answer', body: { answer: 'Merge now' } },
      { url: '/api/questions/q-00000002/answer', body: { answer: 'Wait' } },
    ]));
  });

  it('keeps the answers it could not send, with the reason, and tries only those again', async () => {
    respond = () => (posts.at(-1)?.url.includes('q-00000002') ? Response.json({ error: 'the agent waits for a permission' }, { status: 502 }) : Response.json({}));
    const both = [question(), second];
    const client = new QueryClient();
    const ui = (questions: AgentQuestion[]) => <QueryClientProvider client={client}><AcceptRecommendations questions={questions} /></QueryClientProvider>;
    const { rerender } = render(ui(both));
    await userEvent.click(screen.getByRole('button', { name: 'Accept 2 recommendations' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('1 answer not sent:');
    // The answered one has left the feed: the reason must not go with it.
    rerender(ui([second]));
    expect(screen.getByRole('listitem')).toHaveTextContent('Close PAN-13?WaitNot sent: the agent waits for a permission');
    posts = [];
    respond = () => Response.json({});
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByTestId('accept-recommendations-list')).toBeNull());
    expect(posts.map((post) => post.url)).toEqual(['/api/questions/q-00000002/answer']);
  });

  it('drops a failed answer that was given another way', async () => {
    respond = () => Response.json({ error: 'no' }, { status: 502 });
    const client = new QueryClient();
    const ui = (questions: AgentQuestion[]) => <QueryClientProvider client={client}><AcceptRecommendations questions={questions} /></QueryClientProvider>;
    const { rerender } = render(ui([question(), second]));
    await userEvent.click(screen.getByRole('button', { name: 'Accept 2 recommendations' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send 2 answers' }));
    expect(await screen.findAllByRole('listitem')).toHaveLength(2);
    rerender(ui([question({ status: 'sent', answer: 'Wait' }), second]));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('is offered only for more than one question that all have a recommendation', () => {
    expect(acceptableQuestions([question()])).toEqual([]);
    expect(acceptableQuestions([question(), careful])).toEqual([]);
    expect(acceptableQuestions([question(), question({ id: 'q-2', recommended: null })])).toEqual([]);
    expect(acceptableQuestions([question(), question({ id: 'q-2', askerEnded: true })])).toEqual([]);
    expect(acceptableQuestions([question(), second])).toHaveLength(2);
    const codex = question({ id: 'q-3', source: 'codex', choices: [], recommended: null });
    expect(acceptableQuestions([question(), second, codex]).map((q) => q.id)).toEqual(['q-00000001', 'q-00000002']);
  });
});
