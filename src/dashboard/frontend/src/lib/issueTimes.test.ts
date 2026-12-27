import { describe, expect, it } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';
import { compareIssueTimes, formatSpan, isSlow, issueMoments, longestStep, openWords, stateTime, stepRows, type IssueTimeOrder } from './issueTimes';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 100 * 24 * HOUR;

describe('formatSpan (PAN-7616)', () => {
  it.each([
    [0, 'under 1m'], [59_999, 'under 1m'], [MIN, '1m'], [12 * MIN + 59_000, '12m'], [HOUR, '1h 0m'],
    [3 * HOUR + 7 * MIN, '3h 7m'], [24 * HOUR, '1d 0h'], [52 * HOUR + 59 * MIN, '2d 4h'],
  ])('%d ms: %s', (ms, text) => expect(formatSpan(ms)).toBe(text));
});

describe('stateTime (PAN-7616)', () => {
  const state = (over: Partial<DerivedIssueState>): DerivedIssueState => ({ issueId: 'PAN-1', state: 'in-review', ...over });

  it('is the time since the present step began, against its usual time', () => {
    const at = (minutes: number, usual?: Record<string, number>) => stateTime(state({ times: { spans: [{ step: 'review', from: NOW - minutes * MIN }], usual } }), NOW);
    expect(at(25, { review: 12 * MIN })).toEqual({ ms: 25 * MIN, slow: true });
    expect(at(24, { review: 12 * MIN })).toEqual({ ms: 24 * MIN, slow: false });
    expect(at(23, { review: 12 * MIN })).toEqual({ ms: 23 * MIN, slow: false });
    expect(at(2500)).toEqual({ ms: 2500 * MIN, slow: false });
    expect(at(-3)).toEqual({ ms: 0, slow: false }); // The clock of this device is behind.
  });

  it('is not known without a moment, and there is none where the issue is in no step', () => {
    const unknown = { ms: null, slow: false };
    expect(stateTime(state({ times: { spans: [{ step: 'review', from: null }], usual: { review: 1 } } }), NOW)).toEqual(unknown);
    expect(stateTime(state({}), NOW)).toEqual(unknown);
    for (const name of ['backlog', 'parked', 'closed'] as const) expect(stateTime(state({ state: name }), NOW)).toBeUndefined();
    expect(stateTime(state({ state: 'working', mergedSlice: { number: 4, url: 'u' } }), NOW)).toBeUndefined();
    expect(stateTime(undefined, NOW)).toBeUndefined();
    expect(isSlow(null, 1)).toBe(false);
  });

  it('is the time of the words when they say since when they hold, never strong (PAN-7647)', () => {
    const slow = state({ times: { spans: [{ step: 'review', from: 0 }], usual: { review: 1 } } });
    expect(stateTime(slow, NOW, NOW - 5 * MIN)).toEqual({ ms: 5 * MIN, slow: false });
    expect(stateTime(slow, NOW, null)).toEqual({ ms: null, slow: false });
    expect(stateTime(state({ state: 'backlog' }), NOW, NOW - MIN)).toEqual({ ms: MIN, slow: false });
  });
});

describe('openWords (PAN-7616)', () => {
  const createdAt = new Date(NOW - 28 * HOUR).toISOString();
  it.each([
    [{ createdAt }, false, 'open 1d 4h'],
    [{ createdAt, completedAt: new Date(NOW - 26 * HOUR).toISOString() }, true, 'was open 2h 0m'],
    [{ createdAt }, true, null],
    [{ createdAt: '' }, false, null],
    [undefined, false, null],
  ])('%j, closed %s: %s', (issue, closed, text) => expect(openWords(issue, closed, NOW)).toBe(text));
});

describe('stepRows and longestStep (PAN-7616)', () => {
  it('adds up the stays, counts the finished ones, and names what is missing', () => {
    const rows = stepRows({
      spans: [
        { step: 'build', from: 0, to: 30 * MIN }, { step: 'review', from: 30 * MIN, to: 40 * MIN },
        { step: 'build', from: 40 * MIN, to: 45 * MIN }, { step: 'review', from: 45 * MIN },
      ],
      usual: { review: 5 * MIN },
    }, false, 60 * MIN);
    expect(rows.map(({ step, kind, ms, rounds, present, slow }) => [step, kind, ms / MIN, rounds, present, slow])).toEqual([
      ['plan', 'not-known', 0, 0, false, false], ['start', 'not-known', 0, 0, false, false],
      ['build', 'time', 35, 2, false, false], ['review', 'time', 25, 1, true, true],
      ['tests', 'not-yet', 0, 0, false, false], ['merge', 'not-yet', 0, 0, false, false],
      ['restart', 'not-yet', 0, 0, false, false], ['closing', 'not-yet', 0, 0, false, false],
    ]);
    expect(rows[3]!.usualMs).toBe(5 * MIN);
    expect(longestStep(rows)?.step).toBe('build');
  });

  it('knows no time for the merge under the tests, for a present step without a moment, and none for a step left out', () => {
    const kinds = (rows: ReturnType<typeof stepRows>) => Object.fromEntries(rows.map((row) => [row.step, row.kind]));
    expect(kinds(stepRows({ spans: [{ step: 'plan', from: 0, to: 1 }, { step: 'build', from: 1, to: 2 }, { step: 'tests', from: 2, to: 3, includesMerge: true }, { step: 'closing', from: 3, to: 4 }] }, true, 9)))
      .toEqual({ plan: 'time', start: 'none', build: 'time', review: 'none', tests: 'time', merge: 'not-known', restart: 'none', closing: 'time' });
    const alone = stepRows({ spans: [{ step: 'merge', from: null }] }, false, 9);
    expect(kinds(alone)).toMatchObject({ tests: 'not-known', merge: 'not-known', restart: 'not-yet' });
    expect(longestStep(alone)).toBeUndefined();
  });
});

describe('compareIssueTimes (PAN-7616)', () => {
  const row = (issueId: string, stateSince: number | null, openSince: number | null) => ({ issueId, stateSince, openSince });
  const ROWS = [row('PAN-1', 50, 10), row('PAN-2', null, 40), row('PAN-3', 20, 30), row('PAN-4', 50, 20), row('PAN-5', null, null), row('PAN-6', 50, 20)];
  it.each<[IssueTimeOrder, string]>([
    ['state', '3 6 4 1 2 5'],
    ['open', '1 6 4 3 2 5'],
    ['newest', '2 3 6 4 1 5'],
  ])('%s: %s', (order, ids) => {
    expect([...ROWS].sort((a, b) => compareIssueTimes(order, a, b)).map(({ issueId }) => issueId.slice(4)).join(' ')).toBe(ids);
  });

  it('takes the moments from the derived state and the tracker', () => {
    const issue = { createdAt: new Date(1_000).toISOString() };
    const derived = { issueId: 'PAN-1', state: 'working', times: { spans: [{ step: 'build', from: 7 }] } } as const;
    expect(issueMoments('PAN-1', derived, issue)).toEqual({ issueId: 'PAN-1', stateSince: 7, openSince: 1_000 });
    expect(issueMoments('PAN-1', { ...derived, state: 'closed' }, undefined)).toEqual({ issueId: 'PAN-1', stateSince: null, openSince: null });
  });

  it('sorts by the moment that the row shows (PAN-7647)', () => {
    const derived = { issueId: 'PAN-1', state: 'working', times: { spans: [{ step: 'build', from: 7 }] } } as const;
    const since = (...args: [DerivedIssueState, (number | null)?]) => issueMoments('PAN-1', args[0], undefined, args[1]).stateSince;
    expect(since(derived, 9)).toBe(9);
    expect(since(derived, null)).toBeNull();
    // A part of it is merged: the row has no time in the state.
    expect(since({ ...derived, mergedSlice: { number: 4, url: 'u' } })).toBeNull();
  });
});
