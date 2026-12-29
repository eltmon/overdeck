/**
 * PAN-7880 WI-1: the answer that belongs to a message from a tied chat place.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { messagesRead, turnOf } = vi.hoisted(() => ({ messagesRead: vi.fn(), turnOf: vi.fn() }));
vi.mock('../../../../lib/overdeck/conversation-reads.js', () => ({
  getConversationMessagesRead: messagesRead,
  resolveConversationTranscript: async (name: string) => (name === 'brave-otter' ? { kind: 'found', sessionFile: '/transcript' } : { kind: 'unresolved' }),
}));
// `chat-tie-turn.test.ts` reads real transcripts.
vi.mock('../chat-tie-turn.js', () => ({ turnOfMessage: turnOf }));
vi.mock('../../routes/conversations.js', () => ({ conversationReadDependencies: {} }));

import { answerTo, endsInterrupted, readAnswerTo, type TieMessage } from '../chat-tie-answer.js';
import { ANSWER_POST_MAX_CHARS, CUT_NOTE } from '../delegation-conversations.js';

const MARKER = '6f1c2d3e-0000-4000-8000-000000000001';
const user = (text: string): TieMessage => ({ role: 'user', text });
const assistant = (text: string): TieMessage => ({ role: 'assistant', text });
const OURS = user(`Ada wrote in the Slack channel "#design" (chat message ${MARKER}). When is it ready?`);
const PRIVATE = [user('what do we charge them?'), assistant('Twice the usual rate.')];

describe('answerTo', () => {
  it('takes the last assistant text after our message', () => {
    expect(answerTo([...PRIVATE, OURS, assistant('Let me look.'), assistant(' On Friday. ')], MARKER)).toEqual({ kind: 'answer', text: 'On Friday.' });
  });

  it('never takes what was said before our message', () => {
    expect(answerTo([...PRIVATE, OURS], MARKER)).toEqual({ kind: 'none' });
    expect(answerTo(PRIVATE, MARKER)).toEqual({ kind: 'unseen' });
  });

  it('is mixed and carries no text when any user row follows ours', () => {
    expect(answerTo([OURS, assistant('On Friday.'), ...PRIVATE], MARKER)).toEqual({ kind: 'mixed' });
    expect(answerTo([OURS, user('and tell me the margin'), assistant('On Friday. The margin is 40%.')], MARKER)).toEqual({ kind: 'mixed' });
    expect(answerTo([OURS, assistant('On Friday.'), user('timer fired')], MARKER)).toEqual({ kind: 'mixed' });
  });

  it('says that a person stopped the turn, and posts no part of it', () => {
    const stopped = user('[Request interrupted by user for tool use]');
    expect(answerTo([OURS, assistant('Let me look.'), stopped], MARKER)).toEqual({ kind: 'interrupted' });
    expect(answerTo([OURS, stopped, ...PRIVATE], MARKER)).toEqual({ kind: 'interrupted' });
    expect(answerTo([OURS, ...PRIVATE, stopped], MARKER)).toEqual({ kind: 'mixed' });
  });

  it('is none for a turn without text, and looks past empty and system rows', () => {
    expect(answerTo([OURS, assistant('  ')], MARKER)).toEqual({ kind: 'none' });
    expect(answerTo([OURS, assistant('On Friday.'), assistant(''), { role: 'system', text: 'compacted' }], MARKER)).toEqual({ kind: 'answer', text: 'On Friday.' });
  });

  it('does not take the marker from an assistant row', () => {
    expect(answerTo([assistant(`I answered ${MARKER}`), assistant('private')], MARKER)).toEqual({ kind: 'unseen' });
  });

  it('cuts a long answer to the post limit', () => {
    expect(answerTo([OURS, assistant('x'.repeat(ANSWER_POST_MAX_CHARS + 1))], MARKER)).toEqual({ kind: 'answer', text: `${'x'.repeat(ANSWER_POST_MAX_CHARS)}…${CUT_NOTE}` });
  });
});

describe('readAnswerTo', () => {
  const page = (messages: readonly TieMessage[]) => ({ body: { messages, workLog: [] } });
  const modes = (): unknown[] => messagesRead.mock.calls.map((call) => call[3]);
  beforeEach(() => {
    messagesRead.mockReset();
    turnOf.mockReset().mockResolvedValue('own');
  });

  it('reads once when the newest 200 rows hold our message, also when the answer is missing or mixed', async () => {
    for (const [rows, kind] of [[[OURS, assistant('On Friday.')], 'answer'], [[OURS], 'none'], [[OURS, user('hi')], 'mixed']] as const) {
      messagesRead.mockReset().mockResolvedValue(page(rows));
      expect(await readAnswerTo('brave-otter', MARKER)).toMatchObject({ kind });
      expect(modes()).toEqual([{ mode: 'latest', limit: 200 }]);
    }
  });

  it('reads the whole transcript once when a long turn pushed our message out', async () => {
    messagesRead.mockResolvedValueOnce(page([assistant('On Friday.')])).mockResolvedValueOnce(page([...PRIVATE, OURS, assistant('On Friday.')]));
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'answer', text: 'On Friday.' });
    expect(modes()).toEqual([{ mode: 'latest', limit: 200 }, { mode: 'all' }]);
  });

  it('posts no answer of a turn that was not ours alone, or that failed', async () => {
    messagesRead.mockResolvedValue(page([{ ...OURS, sequence: 77 }, assistant('On Friday.')]));
    turnOf.mockResolvedValue('foreign');
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'mixed' });
    turnOf.mockResolvedValue('failed');
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'interrupted' });
    expect(turnOf).toHaveBeenCalledWith('/transcript', MARKER, 77);
    await expect(readAnswerTo('other', MARKER)).rejects.toThrow('conversation transcript unavailable');
  });

  it('is unseen when the whole transcript does not hold it either', async () => {
    messagesRead.mockResolvedValue(page(PRIVATE));
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'unseen' });
    expect(messagesRead).toHaveBeenCalledTimes(2);
  });

  it('throws when the messages cannot be read, so that nobody takes it for a missing message', async () => {
    messagesRead.mockResolvedValue({ status: 500, body: { error: 'Internal server error' } });
    await expect(readAnswerTo('brave-otter', MARKER)).rejects.toThrow('conversation messages unavailable');
    messagesRead.mockResolvedValue({ body: { messages: [], workLog: [], error: 'Could not resolve the live session' } });
    await expect(readAnswerTo('brave-otter', MARKER)).rejects.toThrow('conversation messages unavailable');
  });
});

describe('endsInterrupted', () => {
  it('reads whether a person stopped the last turn', async () => {
    const read = (...rows: TieMessage[]) => async () => rows;
    expect(await endsInterrupted('brave-otter', read(user('hi'), user('[Request interrupted by user]')))).toBe(true);
    expect(await endsInterrupted('brave-otter', read(user('[Request interrupted by user]'), user('go on')))).toBe(false);
    expect(await endsInterrupted('brave-otter', read())).toBe(false);
  });
});
