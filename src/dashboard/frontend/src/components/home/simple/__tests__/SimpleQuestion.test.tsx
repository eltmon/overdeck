/** PAN-8319 WI-5 (D-17): the AI's question stands in the page, and what a person allows stands before the buttons. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationPendingInputRow } from '../../../../lib/useDecisions';
import type { TerminalPendingPermission } from '../../../../lib/permissionPromptView';
import type { Conversation } from '../../../CommandDeck/conversation-types';
import { useAskUserQuestionUiStore } from '../../../../lib/askUserQuestionUiStore';
import { useLoopPopupHold } from '../../../../lib/loop/loopPopupHold';
import { useAnswerErrors } from '../../../../lib/needsYou/answerErrors';
import { SimpleQuestion, useWaitingQuestion } from '../SimpleQuestion';

const CONVERSATION = { id: 7, name: 'conv-1', cwd: '/home/me/Overdeck/Game', harness: 'claude-code', sessionAlive: true } as Conversation;
const AT = '2027-01-02T10:00:00.000Z';
const QUESTION: Partial<ConversationPendingInputRow> = {
  pendingAskUserQuestion: { toolUseId: 'tool-1', askedAt: AT, questions: [{ question: 'Which color has the sky?', header: 'Sky', options: [{ label: 'Blue' }, { label: 'Black' }] }] },
} as Partial<ConversationPendingInputRow>;
const PERMISSION: TerminalPendingPermission = {
  signature: 'sig', answerable: true, agentLabel: 'Main agent', agentKey: 'main', toolName: 'Bash', header: 'Bash command', clipped: false,
  inputPreview: null, detailLines: ['rm old-game.html', 'Remove the old game'], reason: 'This deletes a file.',
  options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }], since: new Date().toISOString(),
};

let row: Partial<ConversationPendingInputRow>;
let posts: { url: string; body: unknown }[];
let refuse: number | null;
const showEverything = vi.fn();

function Place({ conversation }: { conversation: Conversation }) {
  const question = useWaitingQuestion(conversation);
  return question ? <SimpleQuestion conversation={conversation} question={question} everything={{ show: showEverything, isPending: false }} /> : <p>nothing waits</p>;
}
function show(waits: Partial<ConversationPendingInputRow>, conversation = CONVERSATION) {
  row = waits;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><Place conversation={conversation} /></QueryClientProvider>);
}
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  posts = [];
  refuse = null;
  showEverything.mockClear();
  useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set(), resolvedPlanToolUseIds: new Set() });
  useAnswerErrors.setState({ errors: {} });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json([{ name: 'another', ...QUESTION }, { name: 'conv-1', ...row }]);
    posts.push({ url: String(input), body: JSON.parse(String(init.body)) });
    return refuse ? Response.json({ error: 'The agent terminal is gone' }, { status: refuse }) : Response.json({ ok: true });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('SimpleQuestion', () => {
  it('shows the question with its answers in the page, holds its window, and sends the chosen answer', async () => {
    const { unmount } = show(QUESTION);
    expect(await screen.findByText('Which color has the sky?')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useLoopPopupHold.getState().held).toEqual({ 'conv-1': 1 });
    fireEvent.click(screen.getByRole('button', { name: /Black/ }));
    fireEvent.click(button('Send'));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.url).toContain('/api/conversations/conv-1/');
    expect(JSON.stringify(posts[0]!.body)).toContain('Black');
    expect(screen.getByText('nothing waits')).toBeVisible();
    unmount();
    expect(useLoopPopupHold.getState().held).toEqual({});
  });

  it('shows the question again with a plain sentence when the answer did not arrive', async () => {
    refuse = 500;
    show(QUESTION);
    fireEvent.click(await screen.findByRole('button', { name: /Blue/ }));
    fireEvent.click(button('Send'));
    expect(await screen.findByText('That did not work. Try again.')).toBeVisible();
    expect(screen.getByText('Which color has the sky?')).toBeVisible();
    expect(screen.queryByText(/terminal/)).toBeNull();
  });

  it('shows what a permission allows before the buttons, and sends the answer once', async () => {
    show({ pendingPermission: PERMISSION });
    const request = await screen.findByText(/rm old-game\.html/);
    expect(screen.getByText('This deletes a file.')).toBeVisible();
    const allow = button('Allow once');
    expect(request.compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(allow).toHaveAccessibleDescription(/rm old-game\.html.*This deletes a file\./s);
    fireEvent.click(allow);
    await waitFor(() => expect(posts).toEqual([{ url: '/api/conversations/conv-1/permission', body: { signature: 'sig', choice: 'allow-once' } }]));
    await waitFor(() => expect(button('Do not allow')).toBeDisabled());
  });

  it('shows a plan in full and approves it', async () => {
    show({ pendingProposedPlan: { toolUseId: 'plan-1', askedAt: AT, plan: 'First the sky, then the stars.' } });
    expect(await screen.findByText('First the sky, then the stars.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Read the plan' })).toBeNull();
    fireEvent.click(button('Approve'));
    await waitFor(() => expect(posts.map(({ url }) => url)).toEqual(['/api/conversations/conv-1/plan-action']));
  });

  it.each<[string, Partial<ConversationPendingInputRow>, Conversation]>([
    ['a menu', { pendingInputKinds: ['paneChoice'] }, CONVERSATION],
    ['a permission that cannot be read in full', { pendingPermission: { ...PERMISSION, clipped: true } }, CONVERSATION],
    ['a window of the program', {}, { ...CONVERSATION, needsTerminal: true }],
  ])('leads to the full view for %s', async (_, waits, conversation) => {
    show(waits, conversation);
    expect(await screen.findByText('The AI needs an answer that this page cannot show.')).toBeVisible();
    fireEvent.click(button('Show everything'));
    expect(showEverything).toHaveBeenCalledTimes(1);
  });

  it('takes the end of a turn for no question', async () => {
    show({ pendingInputKinds: ['agentTurnEnded'] });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.getByText('nothing waits')).toBeVisible();
  });
});
