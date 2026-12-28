/** PAN-7683: the list of tickets of a repository whose first turn in the local GitHub state has not come. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDeferred } from '../../../../lib/github-state/deferred.js';
import type { LocalAnswer } from '../../../../lib/github-state/local-state.js';
import { GitHubIssueSchedule } from '../github-issue-schedule.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const REPOSITORIES = ['o/waits', 'o/required'];

let schedule: GitHubIssueSchedule;
const nothing = (): LocalAnswer<string> | null => null;
const due = (force?: 'unknown' | 'all') => schedule.due(REPOSITORIES, nothing, { now: Date.now(), lowData: false, ...(force ? { force } : {}) });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  schedule = new GitHubIssueSchedule();
  schedule.restore(Object.fromEntries(REPOSITORIES.map((name) => [name, { polledAt: NOW - 20 * MINUTE, changedAt: null }])));
  setDeferred(['O/Waits'], HOUR);
});
afterEach(() => {
  setDeferred([], 0);
  vi.useRealTimers();
});

describe('a list that was read 20 minutes ago, while nobody knows whether it changed', () => {
  it('is not due while its repository waits for its turn, also for a look at all that are not known', () => {
    expect(due()).toEqual(['o/required']);
    expect(due('unknown')).toEqual(['o/required']);
    expect(schedule.nextDueAt(['o/waits'], nothing, false)).toBe(Infinity);
  });

  it('is due after an event of its issues, and for a person', () => {
    expect(due('all')).toEqual(REPOSITORIES);
    schedule.noteChanged('o/waits');
    expect(due()).toEqual(REPOSITORIES);
  });

  it('is due as before when the repository does not wait any more and is still not known', () => {
    setDeferred([], HOUR);
    expect(due()).toEqual(REPOSITORIES);
  });

  it('keeps its turn when it was never read', () => {
    schedule = new GitHubIssueSchedule();
    expect(due()).toEqual(REPOSITORIES);
  });
});
