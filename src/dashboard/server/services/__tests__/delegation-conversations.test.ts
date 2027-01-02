/**
 * PAN-6601 WI-1: the conversation doors and the turn reading that the Linear and Slack relays share.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { create, messagesRead } = vi.hoisted(() => ({ create: vi.fn(), messagesRead: vi.fn() }));
vi.mock('../../../../lib/overdeck/conversation-runtime.js', () => ({ handleConversationCreate: create }));
vi.mock('../../../../lib/overdeck/scheduled-message-delivery.js', () => ({ decodeDoorResponse: (response: unknown) => response }));
vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({ generateAiTitle: vi.fn(), getConversationMessagesRead: messagesRead }));
vi.mock('../../routes/conversations.js', () => ({ conversationReadDependencies: {} }));

import {
  ANSWER_TIMEOUT_MS,
  defaultCreateConversation,
  defaultRecentMessages,
  readTurn,
  type RelayMessage,
  type TurnReaders,
  type TurnReading,
} from '../delegation-conversations.js';
import type { ConversationActivity } from '../linear-conversation-activity.js';

const SENT_AT = Date.UTC(2026, 11, 27, 12, 0, 0);
const TURN = { sentAt: SENT_AT, baselineMessageId: 'm1' };
const ENDED: ConversationActivity = { kind: 'read', isWorking: false, turnEnded: true, lastMessageId: 'm2' };
const at = (ms: number): string => new Date(SENT_AT + ms).toISOString();
const ANSWERED: RelayMessage[] = [
  { role: 'user', text: 'why is CI red?', createdAt: at(0) },
  { role: 'assistant', text: ' A test failed. ', createdAt: at(30_000) },
];

function read(activity: ConversationActivity, messages: readonly RelayMessage[] = ANSWERED, after = 60_000, overrides: Partial<TurnReaders> = {}): Promise<TurnReading> {
  return readTurn('brave-otter', TURN, SENT_AT + after, { activity: async () => activity, recentMessages: async () => messages, ...overrides });
}
const refuse = async (): Promise<never> => {
  throw new Error('unreadable');
};

describe('readTurn', () => {
  it('waits without a transcript, while the turn works and while the newest message is the baseline', async () => {
    expect(await read({ kind: 'no-transcript' })).toEqual({ kind: 'waiting' });
    expect(await read({ kind: 'read', isWorking: true, turnEnded: true, lastMessageId: 'm2' })).toEqual({ kind: 'waiting' });
    expect(await read({ kind: 'read', isWorking: false, turnEnded: false, lastMessageId: 'm2' })).toEqual({ kind: 'waiting' });
    expect(await read({ kind: 'read', isWorking: false, turnEnded: true, lastMessageId: 'm1' })).toEqual({ kind: 'waiting' });
    expect(await read({ kind: 'read', isWorking: false, turnEnded: true, lastMessageId: null })).toEqual({ kind: 'waiting' });
  });

  it('returns the answer written since the send, or no_answer when there is only an older one', async () => {
    expect(await read(ENDED)).toEqual({ kind: 'answered', text: 'A test failed.' });
    expect(await read(ENDED, [{ role: 'assistant', text: 'the previous answer', createdAt: at(-60_000) }])).toEqual({ kind: 'no_answer' });
  });

  it('gives neither a question to the operator nor an earlier text of its turn (PAN-8481)', async () => {
    const narration: RelayMessage = { role: 'assistant', text: 'I check the branch first.', createdAt: at(10_000) };
    const question: RelayMessage = { role: 'assistant', text: 'Red or blue?', createdAt: at(20_000), aside: true };
    expect(await read(ENDED, [narration, question])).toEqual({ kind: 'asked' });
    expect(await read(ENDED, [narration, question, ...ANSWERED])).toEqual({ kind: 'answered', text: 'A test failed.' });
    // One from before the send says nothing about this turn.
    expect(await read(ENDED, [{ ...question, createdAt: at(-60_000) }])).toEqual({ kind: 'no_answer' });
  });

  it('reports a missing conversation as ended and a turn older than 30 minutes as timed out', async () => {
    expect(await read({ kind: 'missing' })).toEqual({ kind: 'ended' });
    expect(await read(ENDED, ANSWERED, ANSWER_TIMEOUT_MS)).toMatchObject({ kind: 'answered' });
    expect(await read({ kind: 'missing' }, ANSWERED, ANSWER_TIMEOUT_MS + 1)).toEqual({ kind: 'timed_out' });
  });

  it('names the step that could not be read', async () => {
    expect(await read(ENDED, ANSWERED, 60_000, { activity: refuse })).toEqual({ kind: 'unreadable', step: 'activity' });
    expect(await read(ENDED, ANSWERED, 60_000, { recentMessages: refuse })).toEqual({ kind: 'unreadable', step: 'messages' });
  });
});

describe('defaultRecentMessages', () => {
  it('keeps the mark of a message to the operator alone (PAN-8481)', async () => {
    messagesRead.mockResolvedValue({ body: { messages: [{ id: 'm1', ...ANSWERED[0] }, { id: 'm2', role: 'assistant', text: 'Red or blue?', createdAt: at(1), aside: true }] } });
    expect(await defaultRecentMessages('brave-otter')).toStrictEqual([ANSWERED[0], { role: 'assistant', text: 'Red or blue?', createdAt: at(1), aside: true }]);
  });
});

describe('defaultCreateConversation', () => {
  beforeEach(() => {
    create.mockReset().mockResolvedValue({ status: 201, body: { name: 'brave-otter' } });
  });

  it('sends no issueId when the request has none, and the id when it has one', async () => {
    expect(await defaultCreateConversation({ message: 'hello', projectKey: 'myn' })).toEqual({ status: 201, body: { name: 'brave-otter' } });
    expect(create.mock.calls[0]?.[0]).toStrictEqual({ message: 'hello', projectKey: 'myn' });
    await defaultCreateConversation({ message: 'hello', projectKey: 'myn', issueId: 'MIN-1' });
    expect(create.mock.calls[1]?.[0]).toStrictEqual({ message: 'hello', projectKey: 'myn', issueId: 'MIN-1' });
  });

  it('names the draft folder and its files (PAN-7891)', async () => {
    await defaultCreateConversation({ message: 'hello', projectKey: 'myn', draftId: 'd1', attachments: ['/a.png'] });
    expect(create.mock.calls[0]?.[0]).toStrictEqual({ message: 'hello', projectKey: 'myn', draftId: 'd1', attachments: ['/a.png'] });
  });
});
