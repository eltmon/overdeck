/** PAN-7885: what the writer of a message may read about it afterwards. */
import { describe, expect, it } from 'vitest';

import type { ForeignMessageRecord } from '../../../../lib/overdeck/foreign-message-records.js';
import { writerStatusOf } from '../approval-writer-status.js';

const record = (change: Partial<ForeignMessageRecord>): ForeignMessageRecord => ({
  id: 'm-1', eventKey: 'share:1', kind: 'message', parentId: null, door: 'shared-session', payload: {}, writerId: '2', writerName: 'mia',
  placeKey: 'P', placeLabel: 'Launch', threadKey: 't', target: { issueId: null, conversation: 'otter', projectKey: null, projects: [] },
  text: 'the text of mia', context: { ownerName: 'ed', quoted: null, thread: null, files: 0 }, answerFirst: false, arrivedAtMs: 1,
  status: 'waiting', revision: 1, repeats: 1, editedText: null, reason: null, claimedAtMs: null, endedAtMs: null, lastError: null, passedOn: null,
  autoAtMs: null, autoSeconds: null, autoOff: null, autoTold: false, ...change,
});

const CASES: readonly (readonly [string, Partial<ForeignMessageRecord>, 'waits' | 'approved' | 'ended', string])[] = [
  ['waiting', {}, 'waits', "Your message waits for ed's approval. No model has read it."],
  ['waiting after a try that failed', { lastError: 'Not sent: no', autoOff: 'failed' }, 'waits', "Your message waits for ed's approval now."],
  ['counting', { autoAtMs: 9, autoSeconds: 30 }, 'waits', 'Your message goes on in 30 seconds unless ed stops it. No model has read it.'],
  ['sending', { status: 'sending', claimedAtMs: 5 }, 'approved', 'Ed approved your message. Overdeck works on it now.'],
  ['sent', { status: 'sent', claimedAtMs: 5 }, 'approved', 'Ed approved your message. Overdeck works on it now.'],
  ['sent with a reason', { status: 'sent', claimedAtMs: 5, reason: 'The question was already answered.' }, 'ended', 'The question was already answered.'],
  ['sent by a countdown', { status: 'sent', claimedAtMs: 5, autoAtMs: 4, autoSeconds: 30 }, 'approved', 'Your message went on automatically. Overdeck works on it now.'],
  ['declined with a reason', { status: 'declined', reason: 'Not today' }, 'ended', 'Ed declined your message. They wrote: "Not today"'],
  ['declined while it counted', { status: 'declined', autoAtMs: 9, autoSeconds: 30 }, 'ended', 'Ed declined your message.'],
  ['ended by a countdown, because the writer was removed', { status: 'declined', claimedAtMs: 5, autoAtMs: 4, autoSeconds: 30 }, 'ended', "Your message was not passed on, because you may not write to ed's Overdeck any more."],
  ['expired', { status: 'expired' }, 'ended', 'Ed did not answer within 7 days, so nothing ran. Send it again if you still need it.'],
  ['deleted with its account', { status: 'disconnected', text: '' }, 'ended', 'Your message was deleted before anybody decided about it.'],
];

describe('writerStatusOf', () => {
  it.each(CASES)('%s', (_case, change, state, text) => {
    expect(writerStatusOf(record(change), -29_991)).toEqual({ state, text });
  });

  it.each([
    ['1 second before the end of 30', 1_000, '1 second'],
    ['at a deadline that has passed', -5_000, '1 second'],
    ['with 29 seconds and a part left', 28_200, '29 seconds'],
    ['with 150 seconds left', 150_000, '2 minutes'],
  ])('names the time that is left of a countdown, %s', (_case, left, words) => {
    const now = 1_000_000;
    expect(writerStatusOf(record({ autoAtMs: now + left, autoSeconds: 300 }), now).text).toBe(`Your message goes on in ${words} unless ed stops it. No model has read it.`);
  });

  it.each(CASES)('never says that the owner edited the text: %s', (_case, change, state, text) => {
    const edited = writerStatusOf(record({ ...change, editedText: 'the words of ed' }), -29_991);
    expect(edited).toEqual({ state, text });
    expect(edited.text).not.toMatch(/edit|chang|words of ed/i);
  });

  it('calls an owner without a name "the owner"', () => {
    const context = { ownerName: null, quoted: null, thread: null, files: 0 };
    expect(writerStatusOf(record({ context })).text).toBe("Your message waits for the owner's approval. No model has read it.");
    expect(writerStatusOf(record({ context, status: 'declined' })).text).toBe('The owner declined your message.');
  });
});
