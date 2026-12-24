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
import { AcceptRecommendations, AgentQuestionCard } from '../AgentQuestionCard';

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

  it('shows an ended conversation as such and lets the operator dismiss the question', async () => {
    wrap(<AgentQuestionCard question={question({ askerEnded: true })} />);
    expect(screen.getByTestId('agent-question-card')).toHaveTextContent('Conversation ended');
    await openCard();
    expect(screen.queryByTestId('agent-question-choice')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(posts[0]?.url).toBe('/api/questions/q-00000001/dismiss'));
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

  it('is offered only for more than one question that all have a recommendation', () => {
    expect(acceptableQuestions([question()])).toEqual([]);
    expect(acceptableQuestions([question(), careful])).toEqual([]);
    expect(acceptableQuestions([question(), question({ id: 'q-2', recommended: null })])).toEqual([]);
    expect(acceptableQuestions([question(), question({ id: 'q-2', askerEnded: true })])).toEqual([]);
    expect(acceptableQuestions([question(), second])).toHaveLength(2);
  });
});
