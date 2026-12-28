/** PAN-7683: what the reader says about its questions of the last hour. */
import { describe, expect, it } from 'vitest';

import { PulseCounts } from '../pulse-counts.js';

const MINUTE = 60_000;
const target = (repository: string, short = false) => ({ repository, openPage: 5, finishedPage: 5, numbers: [], short });

describe('PulseCounts', () => {
  it('counts questions, and whole and short ones, and starts again when they are taken', () => {
    const counts = new PulseCounts();
    counts.asked([target('o/a'), target('o/b', true), target('o/c', true)], 0);
    counts.asked([target('o/a')], MINUTE);
    expect(counts.take()).toEqual({ requests: 2, whole: 2, short: 2, lateMs: 0 });
    expect(counts.take()).toEqual({ requests: 0, whole: 0, short: 0, lateMs: 0 });
  });

  it('is late by the time since a repository was first seen as due, not since its last answer', () => {
    const counts = new PulseCounts();
    counts.due(['o/a', 'o/b'], 10 * MINUTE);
    counts.due(['o/a', 'o/b'], 11 * MINUTE);
    counts.asked([target('o/a')], 14 * MINUTE);
    expect(counts.take().lateMs).toBe(4 * MINUTE);
    counts.asked([target('o/a'), target('o/b')], 17 * MINUTE);
    expect(counts.take().lateMs).toBe(7 * MINUTE);
  });

  it('forgets one that is not due any more, for example because its project sleeps now', () => {
    const counts = new PulseCounts();
    counts.due(['o/a'], 0);
    counts.due([], MINUTE);
    counts.due(['o/a'], 60 * MINUTE);
    counts.asked([target('o/a')], 61 * MINUTE);
    expect(counts.take().lateMs).toBe(MINUTE);
  });
});
