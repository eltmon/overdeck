import { describe, expect, it } from 'vitest';
import type { CheckedFact, CheckPlan, KindReason, ProjectFreshness } from '@overdeck/contracts';
import { agoWords, checkedLine, gapAge, freshnessParts, freshnessTooltip, ownOnlyWords } from '../projectFreshness';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 28, 12, 0).getTime();
const checked = (age: number | null, reason?: string): CheckedFact => ({ at: age === null ? null : NOW - age, failure: reason ? { reason, since: null } : null });
const main = (age: number | null, changed: number | null, reason?: string) => ({ ...checked(age, reason), branch: 'main', changedAt: changed === null ? null : NOW - changed });
const project = (facts: ProjectFreshness['facts'], over: Partial<ProjectFreshness> = {}): ProjectFreshness => ({ key: 'a', repositories: ['o/a'], gap: null, plan: null, facts, ...over });
const texts = (facts: ProjectFreshness['facts']) => freshnessParts(project(facts), NOW).map(({ text }) => text);

describe('the age of a fact in words (PAN-7680)', () => {
  it.each([
    [-5 * MINUTE, 'just now'], [59_999, 'just now'], [MINUTE, '1 minute ago'], [35 * MINUTE, '35 minutes ago'], [HOUR - 1, '59 minutes ago'],
    [HOUR, '1 hour ago'], [5 * HOUR, '5 hours ago'], [DAY - 1, '23 hours ago'], [DAY, '1 day ago'], [2 * DAY, '2 days ago'],
  ])('%i ms is %s', (ms, words) => {
    expect(agoWords(ms)).toBe(words);
  });

  it('gives issues and pull requests one part while their words are the same', () => {
    expect(texts({ issues: checked(2 * MINUTE), pullRequests: checked(2 * MINUTE + 5), main: main(MINUTE, 35 * MINUTE) }))
      .toEqual(['Issues and pull requests checked 2 minutes ago', 'main changed 35 minutes ago']);
    expect(texts({ issues: checked(2 * DAY), pullRequests: checked(MINUTE), main: main(MINUTE, 35 * MINUTE) }))
      .toEqual(['Issues checked 2 days ago', 'Pull requests checked 1 minute ago', 'main changed 35 minutes ago']);
  });

  it('says when an old main branch was read, and what was never read', () => {
    expect(texts({ main: main(5 * HOUR, 3 * DAY) })).toEqual(['main changed 3 days ago, as of 5 hours ago']);
    expect(texts({ main: main(HOUR, 3 * DAY) })).toEqual(['main changed 3 days ago']);
    expect(texts({ issues: checked(null), pullRequests: checked(MINUTE) })).toEqual(['Issues never checked', 'Pull requests checked 1 minute ago']);
    expect(texts({})).toEqual([]);
  });

  it('says what could not be checked, with the last success', () => {
    expect(freshnessParts(project({ issues: checked(MINUTE), pullRequests: checked(2 * DAY, 'offline'), main: main(2 * DAY, 3 * DAY, 'offline') }), NOW)).toEqual([
      { text: 'Issues checked 1 minute ago', failed: false },
      { text: 'Pull requests could not be checked, last checked 2 days ago', failed: true },
      { text: 'main could not be checked, last checked 2 days ago', failed: true },
    ]);
    expect(texts({ issues: checked(null, 'offline') })).toEqual(['Issues could not be checked']);
  });
});

describe('the age of a project with a gap', () => {
  const facts = { issues: checked(5 * HOUR), pullRequests: checked(MINUTE) };
  it('is that of its oldest fact, and says a failure', () => {
    expect(gapAge(project(facts, { gap: 'old' }), NOW)).toEqual({ checked: 'checked 5 hours ago', failed: false });
    expect(gapAge(project({ ...facts, main: main(null, null) }, { gap: 'failed' }), NOW)).toEqual({ checked: 'never checked', failed: true });
  });

  it('says never checked without a fact (PAN-7746)', () => {
    expect(gapAge(project({}, { gap: 'failed' }), NOW)).toEqual({ checked: 'never checked', failed: true });
  });

  it('is nothing without a gap, and for a project that the server does not name', () => {
    expect(gapAge(project(facts), NOW)).toBeNull();
    expect(gapAge(undefined, NOW)).toBeNull();
  });
});

describe('of which repositories only the own pull requests are shown (PAN-7902)', () => {
  const words = (repositories: string[], ownOnly?: string[]) => ownOnlyWords(project({ pullRequests: { ...checked(MINUTE), ...(ownOnly ? { ownOnly } : {}) } }, { repositories }));

  it('names them only where the project has others', () => {
    expect(words(['o/a'])).toBeNull();
    expect(words(['o/a'], ['o/a'])).toBe('Shows your own pull requests. This repository has more than 1000 open ones.');
    expect(words(['o/a', 'o/b', 'o/c'], ['o/b'])).toBe('Shows only your own pull requests of o/b: it has more than 1000 open ones.');
    expect(words(['o/a', 'o/b', 'o/c'], ['o/a', 'o/b'])).toBe('Shows only your own pull requests of o/a and o/b: they have more than 1000 open ones.');
  });
});

describe('the tooltip', () => {
  it('has each exact time, both repositories, the reason of a failure and the plan', () => {
    const told = project({ issues: checked(DAY, 'Bad gateway'), pullRequests: checked(null), main: main(MINUTE, 35 * MINUTE) }, {
      repositories: ['o/a', 'o/b'], plan: { kind: 'regular', reason: 'starred', everyMs: 30 * MINUTE },
    });
    expect(freshnessTooltip(told).split('\n')).toEqual([
      'Issues: last checked 2026-12-27 12:00, could not be checked: Bad gateway',
      'Pull requests: never checked',
      'main: last checked 2026-12-28 11:59, newest commit 2026-12-28 11:25',
      'Repositories: o/a, o/b',
      'Details are read every 30 minutes, because you starred it. Opening the project reads them at once.',
    ]);
  });

  const OPENING = ' Opening the project reads them at once.';
  it.each<[CheckPlan['kind'], KindReason, number, string]>([
    ['work', 'agent', MINUTE, 'every few minutes, because an agent works in it.'],
    ['open', 'on-screen', 5 * MINUTE, 'every few minutes, because it is open on a page.'],
    ['quiet', 'none', 6 * HOUR, `every 6 hours, because nothing is under way in it.${OPENING}`],
    ['regular', 'no-events', HOUR, `every hour, because it sends no events.${OPENING}`],
    ['regular', 'a newer one' as KindReason, 5 * MINUTE, `every 5 minutes.${OPENING}`],
  ])('says the pace of a project of kind %s for the reason %s', (kind, reason, everyMs, words) => {
    expect(freshnessTooltip(project({}, { repositories: [], plan: { kind, reason, everyMs } }))).toBe(`Details are read ${words}`);
  });
});

describe('when a project was checked, in one line (PAN-7684)', () => {
  const facts = { issues: checked(3 * DAY), pullRequests: checked(MINUTE) };
  const line = (over: Partial<ProjectFreshness>, asleep: boolean, own: ProjectFreshness['facts'] = facts) => checkedLine(project(own, over), asleep, NOW)?.text;
  const sleep = (...stillRuns: NonNullable<ProjectFreshness['sleep']>['stillRuns']) => ({ sleep: { sinceMs: NOW - 3 * DAY, stillRuns } });

  it('of an awake project is the age of its oldest fact', () => {
    expect(line({}, false)).toBe('checked 3 days ago');
    expect(line({}, false, { issues: checked(null) })).toBe('never checked');
    expect(checkedLine(project({ issues: checked(3 * DAY, 'offline') }), false, NOW)).toEqual({ text: 'could not be checked, last checked 3 days ago', failed: true });
    expect(checkedLine(undefined, false, NOW)).toBeNull();
  });

  it('of a sleeping project says that it is not checked, or why it still is', () => {
    expect(line(sleep(), true)).toBe('not while asleep, last checked 3 days ago');
    expect(line(sleep(), true, { issues: checked(null) })).toBe('not while asleep, never checked');
    expect(line(sleep('agent', 'on-screen'), true)).toBe('asleep, still checked: an agent works in it');
    expect(line(sleep('of-a-newer-server' as never), true)).toBe('asleep, still checked: something runs in it');
    // Put to sleep, or woken, a moment ago: the person's change counts.
    expect(line({}, true)).toBe('asleep');
    expect(line(sleep(), false)).toBe('checked 3 days ago');
  });

  it('gives a sleeping project no planned pace', () => {
    const plan = { kind: 'work', reason: 'agent', everyMs: MINUTE } as const;
    expect(freshnessTooltip(project({}, { repositories: [], plan, ...sleep() }))).toMatch(/^Asleep since .*\. Overdeck does not check it by itself\.$/);
    expect(freshnessTooltip(project({}, { repositories: [], plan, ...sleep('agent', 'pipeline') })))
      .toMatch(/Still checked, because an agent works in it; a ticket moved in the last 24 hours\.$/);
  });
});
