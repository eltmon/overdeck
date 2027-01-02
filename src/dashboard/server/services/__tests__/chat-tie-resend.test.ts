/** PAN-7990 WI-2: which texts of a conversation can be sent again. */
import { describe, expect, it } from 'vitest';

import { answersOf, RESEND_ANSWERS_MAX } from '../chat-tie-resend.js';
import { ANSWER_POST_MAX_CHARS } from '../delegation-conversations.js';

type Row = Parameters<typeof answersOf>[0][number];
const row = (role: Row['role'], id: string, text = `text of ${id}`): Row => ({ role, id, text, createdAt: `at ${id}` });
const ids = (messages: readonly Row[], working = false): string[] => answersOf(messages, working).map(({ id }) => id);

const TALK = [
  row('user', 'q1'), row('assistant', 'a1'), row('assistant', 'a2'), row('assistant', 'empty', ' \n'),
  row('user', 'q2'), row('system', 's1'),
  row('user', 'q3'), row('assistant', 'a3'),
];

describe('the answers that can be sent again', () => {
  it('takes the last text of each turn and leaves out the one that still runs', () => {
    expect(answersOf(TALK, false)).toEqual([{ id: 'a3', at: 'at a3', text: 'text of a3' }, { id: 'a2', at: 'at a2', text: 'text of a2' }]);
    expect(ids(TALK, true)).toEqual(['a2']);
    // The turn that runs has written nothing yet.
    expect(ids([...TALK, row('user', 'q4')], true)).toEqual(['a3', 'a2']);
    expect(ids([])).toEqual([]);
  });

  it('has no row for a turn that ended on a question to the operator (PAN-8481)', () => {
    const question: Row = { ...row('assistant', 'aside'), aside: true };
    expect(ids([...TALK, row('user', 'q4'), row('assistant', 'narration'), question])).toEqual(['a3', 'a2']);
    expect(ids([...TALK, row('user', 'q4'), question, row('assistant', 'a4')])).toEqual(['a4', 'a3', 'a2']);
  });

  it('lists the 20 newest', () => {
    const long = Array.from({ length: 30 }, (_, turn) => [row('user', `q${turn}`), row('assistant', `a${turn}`)]).flat();
    expect(ids(long)).toEqual(Array.from({ length: RESEND_ANSWERS_MAX }, (_, back) => `a${29 - back}`));
  });

  it('shows the text as it would be posted: cut, without secrets and without mentions', () => {
    const token = ['ghp', 'a'.repeat(36)].join('_');
    const [answer] = answersOf([row('assistant', 'a1', `Ask <users/all>. ${token} ${'x'.repeat(ANSWER_POST_MAX_CHARS)}`)], false);
    expect(answer!.text).toContain('<\u200busers/all>');
    expect(answer!.text).not.toContain(token);
    expect(answer!.text.length).toBeLessThan(ANSWER_POST_MAX_CHARS + 500);
  });
});
