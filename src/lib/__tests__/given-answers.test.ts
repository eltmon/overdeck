/** PAN-7905: the answers given outside a chat, which the closed message of a chat ask names. In memory only. */
import { beforeEach, describe, expect, it } from 'vitest';

import { givenAnswerSince, noteGivenAnswer, resetGivenAnswers } from '../given-answers.js';

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const HOUR = 3_600_000;
const note = (answer: string) => ({ answers: [answer] });
const read = (subject: string, ref: string, since = 0, now = NOW) => givenAnswerSince(subject, ref, since, now);

beforeEach(() => resetGivenAnswers());

describe('given answers', () => {
  it('returns the newest note of the same subject and ref', () => {
    noteGivenAnswer('agent-pan-1', 'toolu_1', note('first'), NOW - 2);
    noteGivenAnswer('agent-pan-1', 'toolu_1', note('second'), NOW - 1);
    expect(read('agent-pan-1', 'toolu_1')).toEqual(note('second'));
    expect(read('agent-pan-1', 'toolu_2')).toBeNull();
  });

  it('keeps two subjects with one ref apart', () => {
    noteGivenAnswer('agent-pan-1', 'sha256:ab', { behavior: 'allow' }, NOW);
    expect(read('agent-pan-2', 'sha256:ab')).toBeNull();
    noteGivenAnswer('agent-pan-2', 'sha256:ab', { behavior: 'deny' }, NOW);
    expect(read('agent-pan-1', 'sha256:ab')).toEqual({ behavior: 'allow' });
    expect(read('agent-pan-2', 'sha256:ab')).toEqual({ behavior: 'deny' });
  });

  it('returns a note only from the given time on', () => {
    noteGivenAnswer('otter', 'toolu_1', { message: 'yes' }, NOW);
    expect(read('otter', 'toolu_1', NOW)).toEqual({ message: 'yes' });
    expect(read('otter', 'toolu_1', NOW + 1)).toBeNull();
  });

  it('drops a note after 24 hours', () => {
    noteGivenAnswer('otter', 'toolu_1', note('a'), NOW);
    expect(read('otter', 'toolu_1', 0, NOW + 24 * HOUR)).toEqual(note('a'));
    expect(read('otter', 'toolu_1', 0, NOW + 24 * HOUR + 1)).toBeNull();
  });

  it('keeps at most 500 notes, the oldest out first', () => {
    for (let i = 0; i < 501; i += 1) noteGivenAnswer('otter', `toolu_${i}`, note(`${i}`), NOW);
    expect(read('otter', 'toolu_0')).toBeNull();
    expect(read('otter', 'toolu_1')).toEqual(note('1'));
    expect(read('otter', 'toolu_500')).toEqual(note('500'));
  });
});
