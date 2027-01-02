/** PAN-8319 WI-5 (D-16): "Try again" wakes a session that has ended, and sends the message once. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, FailedMessage } from '../../../chat/chat-types';
import type { Conversation } from '../../../CommandDeck/conversation-types';
import { useComposerStore } from '../../../../lib/composerStore';
import { MessageSendError } from '../../../../lib/composerSend';
import { SimpleFailure } from '../SimpleFailure';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/composerSend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/composerSend')>()),
  sendConversationMessage: send,
}));

const ALIVE = { id: 7, name: 'conv-1', sessionAlive: true } as Conversation;
const ENDED = { ...ALIVE, sessionAlive: false } as Conversation;
const FAILED: FailedMessage = { id: 'f1', text: 'Make it slower', createdAt: new Date().toISOString(), kind: 'prompt', clientMessageId: 'mine', retryable: true, deliveryUnknown: true };
/** In order: what went to the server. */
let steps: string[];
let resume: () => Promise<Response>;

let readAll: () => Promise<readonly ChatMessage[]>;

function show(conversation: Conversation, unsent?: FailedMessage, text: string | null = 'A small game') {
  if (unsent) useComposerStore.setState({ byConversation: { 'conv-1': { ...emptySlice(), failed: [unsent] } } });
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><SimpleFailure conversation={conversation} saved={[]} text={text} readAll={readAll} unsent={unsent} /></QueryClientProvider>);
}
function emptySlice() {
  useComposerStore.getState().addOptimistic('conv-1', 'x', 0, { clientMessageId: 'x' });
  const slice = useComposerStore.getState().byConversation['conv-1']!;
  return { ...slice, optimistic: [] };
}
const slice = () => useComposerStore.getState().byConversation['conv-1'];
const press = () => fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

beforeEach(() => {
  steps = [];
  readAll = () => Promise.reject(new Error('not asked for'));
  resume = async () => Response.json(ALIVE);
  send.mockReset().mockImplementation(async (_name: string, text: string) => { steps.push(text); return null; });
  useComposerStore.setState({ byConversation: {} });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    steps.push(`${String(input)} ${String(init?.body)}`);
    return resume();
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const RESUMED = '/api/conversations/conv-1/resume {"sendResumeContract":false}';

describe('SimpleFailure', () => {
  it('says that it is not the fault of the person', () => {
    show(ALIVE);
    expect(screen.getByRole('alert')).toHaveTextContent('This did not work, and it is not your fault. Your message is saved.');
  });

  it('only sends the message when the session lives', async () => {
    show(ALIVE);
    press();
    await waitFor(() => expect(steps).toEqual(['A small game']));
    expect(slice()?.optimistic.map(({ text }) => text)).toEqual(['A small game']);
  });

  it('reads back to the message of the person when a long turn stands before it', async () => {
    readAll = async () => [{ id: 'u1', role: 'user', text: 'Make it blue', createdAt: '2027-01-01T00:00:00Z' }];
    show(ALIVE, undefined, null);
    press();
    await waitFor(() => expect(steps).toEqual(['Make it blue']));
    expect(slice()?.optimistic[0]).toMatchObject({ echoBaselineIds: ['u1'] });
  });

  it('sends nothing and can be pressed again when the earlier messages cannot be read', async () => {
    readAll = async () => { throw new Error('no'); };
    show(ENDED, undefined, null);
    press();
    await waitFor(() => expect(screen.getByRole('button')).toBeEnabled());
    expect(steps).toEqual([]);
  });

  it('starts a session again that has ended, then sends the message once', async () => {
    let answer!: (response: Response) => void;
    resume = () => new Promise((resolve) => { answer = resolve; });
    show(ENDED);
    press();
    press();
    await waitFor(() => expect(steps).toEqual([RESUMED]));
    expect(screen.getByRole('button')).toBeDisabled();
    answer(Response.json(ALIVE));
    await waitFor(() => expect(steps).toEqual([RESUMED, 'A small game']));
    await waitFor(() => expect(screen.getByRole('button')).toBeEnabled());
  });

  it('keeps the message when the session does not start', async () => {
    resume = async () => Response.json({ error: 'no' }, { status: 500 });
    show(ENDED);
    press();
    await waitFor(() => expect(slice()?.failed.map(({ text }) => text)).toEqual(['A small game']));
    expect(send).not.toHaveBeenCalled();
  });

  it('sends a message that may have arrived under its own id', async () => {
    show(ENDED, FAILED);
    press();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(steps).toEqual([RESUMED, 'Make it slower']);
    expect(send.mock.calls[0]![5]).toMatchObject({ clientMessageId: 'mine', retry: true });
    expect(slice()?.failed).toEqual([]);
  });

  it('sends a message that was refused as a new one', async () => {
    show(ALIVE, { ...FAILED, retryable: false });
    send.mockRejectedValueOnce(new MessageSendError('no', { status: 409, retryable: false }));
    press();
    await waitFor(() => expect(slice()?.failed).toHaveLength(1));
    expect(send.mock.calls[0]![5].clientMessageId).not.toBe('mine');
  });
});
