/** PAN-7683: when the next question to GitHub goes out, and which repositories it holds. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkPlanOf, resetCheckPlansForTests, setCheckPlans } from '../check-plans.js';
import { isDeferred, isRequired, nextRequest, nextRequestAt, PULSE_BATCH, type PulseFacts, type RepositoryPulseFacts } from '../pulse-plan.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const QUIET = { kind: 'quiet', reason: 'none', everyMs: 6 * HOUR } as const;
const REGULAR = { kind: 'regular', reason: 'no-events', everyMs: 30 * MINUTE } as const;
const OPEN = { kind: 'open', reason: 'on-screen', everyMs: 5 * MINUTE } as const;
const WORK = { kind: 'work', reason: 'agent', everyMs: MINUTE } as const;

/** `asked`: how many minutes ago; null for never. */
const repo = (repository: string, plan: RepositoryPulseFacts['plan'], asked: number | null, over: Partial<RepositoryPulseFacts> = {}): RepositoryPulseFacts => ({
  repository, plan, askedAt: asked === null ? null : NOW - asked * MINUTE, hasSavedWork: false, suspect: null, aloneFailures: 0, failed: false, urgentAt: Infinity, askedFor: false, wantedAt: null, movedUp: false, asleep: false, ...over,
});
/** `answered`: how many minutes ago a request was last answered. */
const facts = (repositories: RepositoryPulseFacts[], answered: number | null, over: Partial<PulseFacts> = {}): PulseFacts => ({
  repositories, startedAt: NOW - 3 * HOUR, answeredAt: answered === null ? null : NOW - answered * MINUTE, lowData: false, attended: true, size: PULSE_BATCH, ...over,
});
/** In how many minutes the next request goes out. */
const inMinutes = (given: PulseFacts) => (nextRequestAt(given) - NOW) / MINUTE;

describe('who is required', () => {
  it.each([
    ['work', WORK, {}, true], ['a project on a page', OPEN, {}, true], ['a regular one', REGULAR, {}, false], ['a quiet one', QUIET, {}, false],
    ['one with a saved pull request of the pipeline', QUIET, { hasSavedWork: true }, true],
    ['one whose plan is not known', 'not-known', {}, true], ['one before the first look', 'no-look-yet', {}, false],
    ['work that rests', WORK, { asleep: true }, false],
  ] as const)('%s', (_name, plan, over, required) => {
    expect(isRequired(repo('o/r', plan, null, over))).toBe(required);
  });

  it('deferred is what waits for its first turn, and nothing before the first look', () => {
    expect([repo('a/a', QUIET, null), repo('b/b', QUIET, 1), repo('c/c', WORK, null), repo('d/d', 'no-look-yet', null), repo('e/e', QUIET, null, { asleep: true })].map(isDeferred))
      .toEqual([true, false, false, false, false]);
  });
});

describe('when the next request goes out', () => {
  it.each([
    ['work keeps 5 minutes, not its minute', WORK, 3, 3, {}, 2],
    ['a page 5 minutes', OPEN, 1, 1, {}, 4],
    ['events make it 15', { ...WORK, everyMs: 15 * MINUTE }, 1, 1, {}, 14],
    ['low-data mode makes it 15', WORK, 1, 1, { lowData: true }, 14],
    ['nobody there makes it 30', WORK, 1, 1, { attended: false }, 29],
    ['an unknown plan keeps 5', 'not-known', 1, 1, {}, 4],
  ] as const)('%s', (_name, plan, asked, answered, over, minutes) => {
    expect(inMinutes(facts([repo('o/r', plan, asked)], answered, over))).toBe(minutes);
  });

  it('a required one that was not asked since the start goes at once, whatever went out before', () => {
    expect(nextRequest(facts([repo('o/r', WORK, null)], 0), NOW)).toEqual(['o/r']);
  });

  it('a background one waits until no request went out for 5 minutes', () => {
    const due = repo('o/r', REGULAR, 31);
    expect(inMinutes(facts([due], 1))).toBe(4);
    expect(nextRequest(facts([due], 1), NOW)).toEqual([]);
    expect(nextRequest(facts([due], 5), NOW)).toEqual(['o/r']);
    expect(inMinutes(facts([due], 1, { lowData: true }))).toBe(14);
  });

  it('with nobody there it waits 30 minutes, but the first round goes on every 5', () => {
    expect(inMinutes(facts([repo('o/r', REGULAR, 31)], 1, { attended: false }))).toBe(29);
    expect(inMinutes(facts([repo('o/r', REGULAR, 31), repo('o/new', QUIET, null)], 1, { attended: false }))).toBe(4);
    expect(inMinutes(facts([repo('o/new', QUIET, null)], 1, { attended: false, lowData: true }))).toBe(14);
  });

  it('nothing answered yet: a background one goes at once', () => {
    expect(nextRequest(facts([repo('o/r', QUIET, null)], null), NOW)).toEqual(['o/r']);
  });

  it('never, when there is nothing or all of it rests', () => {
    expect(nextRequestAt(facts([], null))).toBe(Infinity);
    expect(nextRequestAt(facts([repo('o/r', WORK, null, { asleep: true })], null))).toBe(Infinity);
  });

  it('what somebody waits for goes at its own time, also when it rests', () => {
    expect(inMinutes(facts([repo('o/r', QUIET, 1, { urgentAt: NOW + MINUTE, asleep: true })], 0))).toBe(1);
  });
});

describe('who rides along', () => {
  const starter = repo('o/starter', OPEN, 5);

  it.each([[25, true], [24.9, false], [15, false]])('a background one asked %d of its 30 minutes ago: %s', (asked, rides) => {
    expect(nextRequest(facts([starter, repo('o/r', REGULAR, asked)], 1), NOW)).toEqual(rides ? ['o/starter', 'o/r'] : ['o/starter']);
  });

  it('the pace that counts is the one with the floor', () => {
    const low = facts([repo('o/starter', OPEN, 15), repo('o/r', OPEN, 12)], 1, { lowData: true });
    expect(nextRequest(low, NOW)).toEqual(['o/starter']);
  });

  it('in the order: asked for, waited on, wanted, required, moved up, background; in each the most overdue first', () => {
    const all = [
      repo('bg/late', REGULAR, 40), repo('bg/later', REGULAR, 60), repo('bg/never', QUIET, null), repo('bg/never2', QUIET, null), repo('ahead', QUIET, null, { movedUp: true }),
      repo('req/late', OPEN, 6), repo('req/later', OPEN, 8), repo('wanted', QUIET, 1, { wantedAt: NOW + MINUTE }),
      repo('waited', QUIET, 1, { urgentAt: NOW }), repo('asked', QUIET, 1, { urgentAt: NOW, askedFor: true }),
    ];
    const order = ['asked', 'waited', 'wanted', 'req/later', 'req/late', 'ahead', 'bg/never', 'bg/never2', 'bg/later', 'bg/late'];
    expect(nextRequest(facts(all, 1), NOW)).toEqual(order);
    expect(nextRequest(facts(all, 1, { size: 7 }), NOW)).toEqual(order.slice(0, 7));
  });

  it('nobody who rests, unless something is wanted of it', () => {
    const asleep = { asleep: true };
    expect(nextRequest(facts([starter, repo('o/r', QUIET, null, asleep), repo('o/event', QUIET, null, { ...asleep, wantedAt: NOW })], 1), NOW)).toEqual(['o/event', 'o/starter']);
  });

  it('wanted alone starts nothing: the reader says when', () => {
    expect(nextRequest(facts([repo('o/r', QUIET, 1, { wantedAt: NOW - MINUTE })], 1), NOW)).toEqual([]);
  });
});

describe('those of a request that failed', () => {
  const suspect = (name: string, group: number, over: Partial<RepositoryPulseFacts> = {}) => repo(name, QUIET, null, { suspect: { group }, ...over });

  it('come after the others, the larger group first, and never with others or another group', () => {
    const all = [suspect('s2/a', 2), suspect('s4/a', 4), suspect('s2/b', 2), suspect('s2/c', 2), repo('o/r', OPEN, 6), suspect('s4/b', 4)];
    expect(nextRequest(facts(all, 1), NOW)).toEqual(['o/r']);
    const alone = all.filter((one) => one.repository !== 'o/r');
    expect(nextRequest(facts(alone, 0), NOW)).toEqual(['s4/a', 's4/b']);
    expect(nextRequest(facts(alone.filter((one) => one.suspect!.group === 2), 0), NOW)).toEqual(['s2/a', 's2/b']);
  });

  it('one that somebody asked for goes before the others', () => {
    const all = [repo('o/r', OPEN, 6), suspect('s2/a', 2), suspect('s2/b', 2, { urgentAt: NOW, askedFor: true })];
    expect(nextRequest(facts(all, 1), NOW)).toEqual(['s2/b', 's2/a']);
  });

  it.each([[1, 5], [2, 10], [3, 20], [7, 320], [8, 360], [30, 360]])('after %i failures alone it waits %i minutes', (aloneFailures, minutes) => {
    expect(inMinutes(facts([suspect('o/r', 1, { askedAt: NOW, aloneFailures })], 0))).toBe(minutes);
  });

  it('is neither deferred nor asked while it rests', () => {
    expect(isDeferred(suspect('o/r', 2))).toBe(false);
    expect(nextRequestAt(facts([suspect('o/r', 2, { asleep: true })], 0))).toBe(Infinity);
  });
});

describe('the plan of each repository', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW }); resetCheckPlansForTests(); });
  afterEach(() => { vi.useRealTimers(); });

  it('is not there before the first look, and not known once it is too old or does not name the repository', () => {
    expect(checkPlanOf('o/r')).toBe('no-look-yet');
    setCheckPlans(new Map([['O/R', QUIET]]), 5 * MINUTE);
    expect([checkPlanOf('o/R'), checkPlanOf('o/other')]).toEqual([QUIET, 'not-known']);
    vi.advanceTimersByTime(5 * MINUTE - 1);
    expect(checkPlanOf('o/r')).toEqual(QUIET);
    vi.advanceTimersByTime(1);
    expect(checkPlanOf('o/r')).toBe('not-known');
  });
});
