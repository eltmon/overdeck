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
const { endsOf } = vi.hoisted(() => ({ endsOf: vi.fn() }));
vi.mock('../conversation/turn-ends.js', () => ({ turnEndsOf: endsOf }));
vi.mock('../../../../lib/overdeck/conversations.js', () => ({ getConversationByName: () => ({ harness: 'codex' }) }));
vi.mock('../../routes/conversations.js', () => ({ conversationReadDependencies: {} }));

import { answerTo, endsInterrupted, readAnswerTo, type TieMessage } from '../chat-tie-answer.js';
import { ANSWER_POST_MAX_CHARS, CUT_NOTE } from '../delegation-conversations.js';

const MARKER = '6f1c2d3e-0000-4000-8000-000000000001';
const user = (text: string): TieMessage => ({ role: 'user', text });
const assistant = (text: string): TieMessage => ({ role: 'assistant', text });
const aside = (text: string): TieMessage => ({ role: 'assistant', text, aside: true });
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

  it('is mixed when any user row follows ours, with the last text for the owner', () => {
    expect(answerTo([OURS, assistant('On Friday.'), ...PRIVATE], MARKER)).toEqual({ kind: 'mixed', text: 'Twice the usual rate.' });
    expect(answerTo([OURS, user('and tell me the margin'), assistant('On Friday. The margin is 40%.')], MARKER)).toEqual({ kind: 'mixed', text: 'On Friday. The margin is 40%.' });
    expect(answerTo([OURS, assistant('On Friday.'), user('timer fired')], MARKER)).toEqual({ kind: 'mixed', text: 'On Friday.' });
    expect(answerTo([assistant('before'), OURS, user('timer fired'), assistant(' ')], MARKER)).toEqual({ kind: 'mixed' });
  });

  describe('and the ends of the turns are known (PAN-8023 D-9)', () => {
    const at = (second: number, message: TieMessage): TieMessage => ({ ...message, createdAt: new Date(second * 1000).toISOString() });
    const ended = (onText: boolean) => (ends: readonly number[], ...rows: TieMessage[]) => answerTo(rows, MARKER, { at: ends.map((second) => second * 1000), onText });
    const mixed = ended(false);
    const inClaude = ended(true);
    const later = [at(20, user('the build is done')), at(25, assistant('Our margin is 40%.'))];

    it('takes the text that ended our turn, not one of a later turn or of an earlier end', () => {
      expect(mixed([5, 12, 25], at(10, OURS), at(11, assistant('On Friday.')), ...later)).toEqual({ kind: 'mixed', text: 'On Friday.' });
    });

    it('takes no narration for the answer', () => {
      const narrated = [at(10, OURS), at(11, assistant('Let me look.')), at(12, user('and the price?')), at(14, assistant('On Friday.'))];
      expect(mixed([15], ...narrated)).toEqual({ kind: 'mixed', text: 'On Friday.' });
    });

    it('takes the text of a Claude Code message whose thinking ended the turn first', () => {
      expect(inClaude([13, 14, 24, 25], at(10, OURS), at(11, assistant('Let me look.')), at(14, assistant('On Friday.')), ...later)).toEqual({ kind: 'mixed', text: 'On Friday.' });
    });

    it('has no text when our turn wrote none, and the last one when no end of it is known', () => {
      expect(mixed([12, 26], at(10, OURS), ...later)).toEqual({ kind: 'mixed' });
      expect(mixed([5], at(10, OURS), at(11, assistant('On Friday.')), ...later)).toEqual({ kind: 'mixed', text: 'Our margin is 40%.' });
    });
  });

  it('says that a person stopped the turn, and posts no part of it', () => {
    const stopped = user('[Request interrupted by user for tool use]');
    expect(answerTo([OURS, assistant('Let me look.'), stopped], MARKER)).toEqual({ kind: 'interrupted' });
    expect(answerTo([OURS, stopped, ...PRIVATE], MARKER)).toEqual({ kind: 'interrupted' });
    expect(answerTo([OURS, ...PRIVATE, stopped], MARKER)).toMatchObject({ kind: 'mixed' });
  });

  it('is none for a turn without text, and looks past empty and system rows', () => {
    expect(answerTo([OURS, assistant('  ')], MARKER)).toEqual({ kind: 'none' });
    expect(answerTo([OURS, assistant('On Friday.'), assistant(''), { role: 'system', text: 'compacted' }], MARKER)).toEqual({ kind: 'answer', text: 'On Friday.' });
  });

  it('never takes a question to the operator for the answer, nor an earlier text in its place (PAN-8481)', () => {
    const asked = [OURS, assistant('I check the branch first.'), aside('Red or blue?')];
    expect(answerTo(asked, MARKER)).toEqual({ kind: 'asked' });
    expect(answerTo([...asked, assistant('On Friday.')], MARKER)).toEqual({ kind: 'answer', text: 'On Friday.' });
    expect(answerTo([...asked, user('blue')], MARKER)).toEqual({ kind: 'mixed' });
    const timed = asked.map((message, second) => ({ ...message, createdAt: new Date(second * 1000).toISOString() }));
    const later = [{ ...user('blue'), createdAt: new Date(9000).toISOString() }, { ...assistant('Our margin is 40%.'), createdAt: new Date(10_000).toISOString() }];
    expect(answerTo([...timed, ...later], MARKER, { at: [5000, 11_000], onText: false })).toEqual({ kind: 'mixed' });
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
    endsOf.mockReset().mockResolvedValue([]);
  });

  it('reads once when the newest 200 rows hold our message, also when the answer is missing or mixed', async () => {
    for (const [rows, kind] of [[[OURS, assistant('On Friday.')], 'answer'], [[OURS], 'none'], [[OURS, user('hi')], 'mixed']] as const) {
      messagesRead.mockReset().mockResolvedValue(page(rows));
      expect(await readAnswerTo('brave-otter', MARKER)).toMatchObject({ kind });
      expect(modes()).toEqual([{ mode: 'latest', limit: 200 }]);
    }
  });

  it('says that the turn ended on a question to the operator', async () => {
    messagesRead.mockResolvedValue(page([OURS, aside('Red or blue?')]));
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'asked' });
    expect(turnOf).not.toHaveBeenCalled();
  });

  it('reads the whole transcript once when a long turn pushed our message out', async () => {
    messagesRead.mockResolvedValueOnce(page([assistant('On Friday.')])).mockResolvedValueOnce(page([...PRIVATE, OURS, assistant('On Friday.')]));
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'answer', text: 'On Friday.' });
    expect(modes()).toEqual([{ mode: 'latest', limit: 200 }, { mode: 'all' }]);
  });

  it('gives no answer to post of a turn that was not ours alone, or that failed', async () => {
    messagesRead.mockResolvedValue(page([{ ...OURS, sequence: 77 }, assistant('On Friday.')]));
    turnOf.mockResolvedValue('foreign');
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'mixed', text: 'On Friday.' });
    expect(endsOf).toHaveBeenCalledWith('/transcript', 'codex-rollout-jsonl');
    turnOf.mockResolvedValue('failed');
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'interrupted' });
    expect(turnOf).toHaveBeenCalledWith('/transcript', MARKER, 77);
    await expect(readAnswerTo('other', MARKER)).rejects.toThrow('conversation transcript unavailable');
  });

  it('still has the last text for the owner when the ends of the turns cannot be read', async () => {
    messagesRead.mockResolvedValue(page([OURS, assistant('On Friday.'), user('hi')]));
    endsOf.mockRejectedValue(new Error('gone'));
    expect(await readAnswerTo('brave-otter', MARKER)).toEqual({ kind: 'mixed', text: 'On Friday.' });
    expect(await readAnswerTo('other', MARKER)).toEqual({ kind: 'mixed', text: 'On Friday.' });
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
