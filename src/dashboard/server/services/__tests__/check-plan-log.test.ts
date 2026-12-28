import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../project-freshness.js', () => ({ sharedProjectLook: vi.fn() }));

import { checkPlanOf, resetCheckPlansForTests } from '../../../../lib/github-state/check-plans.js';
import type { GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { CheckComparison, LINE_MS, LOOK_MS, lookAtCheckPlans, startCheckPlanLog } from '../check-plan-log.js';
import { issueStateGaps, resetIssueStatesKnownForTests } from '../issue-states-known.js';
import type { ProjectLook } from '../project-freshness.js';
import type { RepositoryDecisions } from '../repository-facts.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const NONE = { turns: 0, nothingDue: 0, ciLeft: 0 };

describe('CheckComparison (PAN-7680)', () => {
  const read = (comparison: CheckComparison, minute: number, over: Partial<Parameters<CheckComparison['repository']>[0]> = {}) =>
    comparison.repository({ repository: 'o/r', readAtMs: NOW + minute * MINUTE, everyMs: 30 * MINUTE, eventsArrive: false, content: 'same', ...over });

  it('counts from the last read that would have run, not from the last real one', () => {
    const comparison = new CheckComparison();
    for (let minute = 0; minute < 60; minute += 5) read(comparison, minute);
    // 12 reads; those at 0 and 30 minutes would run.
    expect(comparison.takeLine([], NONE)).toContain('the pulse asked 12 times about a repository, 10 would be left out (0 had news);');
  });

  it('a quiet repository read every 5 minutes for an hour keeps one of its 12 reads, and none in the next hour', () => {
    const comparison = new CheckComparison();
    for (let minute = 0; minute < 60; minute += 5) read(comparison, minute, { everyMs: 6 * HOUR });
    expect(comparison.takeLine([], NONE)).toContain('asked 12 times about a repository, 11 would be left out');
    for (let minute = 60; minute < 120; minute += 5) read(comparison, minute, { everyMs: 6 * HOUR });
    expect(comparison.takeLine([], NONE)).toContain('asked 12 times about a repository, 12 would be left out');
  });

  it('allows a read to come 30 seconds early', () => {
    const comparison = new CheckComparison();
    read(comparison, 0);
    read(comparison, 29.5);
    read(comparison, 58.9);
    expect(comparison.takeLine([], NONE)).toContain('asked 3 times about a repository, 1 would be left out');
  });

  it('counts a look without a new read as nothing', () => {
    const comparison = new CheckComparison();
    read(comparison, 0);
    read(comparison, 0, { content: 'a webhook changed it' });
    expect(comparison.takeLine([], NONE)).toContain('asked 1 times');
  });

  it('names what had news only without events, at most three', () => {
    const comparison = new CheckComparison();
    for (const repository of ['a/b', 'c/d', 'e/f', 'g/h', 'i/j']) {
      read(comparison, 0, { repository });
      read(comparison, 5, { repository, content: 'new', eventsArrive: repository === 'i/j' });
      read(comparison, 10, { repository, content: 'new' });
    }
    expect(comparison.takeLine([], NONE)).toContain('10 would be left out (4 had news: a/b, c/d, e/f and 1 more);');
  });

  it('says how many turns of the details came round, and what waits, also in an hour without a pulse', () => {
    expect(new CheckComparison().takeLine([], { turns: 14, nothingDue: 106, ciLeft: 9 }))
      .toContain("details: 120 turns came round, 14 were used, 106 had nothing due; CI of main: 9 reads wait for their project's turn. Now:");
  });

  it('says how many repositories have each kind, and starts again after the line', () => {
    const comparison = new CheckComparison();
    read(comparison, 0);
    const plan = { everyMs: 1 };
    expect(comparison.takeLine([
      { ...plan, kind: 'work', reason: 'agent' }, { ...plan, kind: 'regular', reason: 'no-events' }, { ...plan, kind: 'regular', reason: 'starred' }, { ...plan, kind: 'quiet', reason: 'none' },
    ], NONE)).toBe('[check-plan] last hour: the pulse asked 1 times about a repository, 0 would be left out (0 had news); details: 0 turns came round, 0 were used, 0 had nothing due; '
      + 'CI of main: 0 reads wait for their project\'s turn. '
      + 'Now: work 1, open 0, regular 2 (1 only because no events arrive), quiet 1. The pulse left nothing out.');
    expect(comparison.takeLine([], NONE)).toBeNull();
  });
});

describe('startCheckPlanLog (PAN-7680)', () => {
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;
  let stop = (): void => undefined;
  let confirmedAt: number;
  let sha: string;
  const decisions = {
    projects: new Map([['r', ['o/r']]]),
    repositories: new Map([['o/r', { facts: { eventsArrive: false }, plan: { kind: 'quiet', reason: 'none', everyMs: 6 * HOUR, dueAtMs: 0 } }]]),
  } as unknown as RepositoryDecisions;
  let projects: Array<{ key: string; gap: 'old' | 'failed' | null }>;
  const lookAtProjects = vi.fn(async () => ({ decisions, projects }) as unknown as ProjectLook);
  const localState = () => ({
    defaultBranch: () => ({ value: { sha, checks: 'none' }, confirmedAt, restored: false }),
    openPullRequests: () => ({ value: [], confirmedAt, restored: false }),
    issuesChangedAt: () => null,
  }) as unknown as GitHubLocalState;
  const details = { take: vi.fn(), takeCounts: vi.fn(() => NONE) };
  const start = () => { stop = startCheckPlanLog(details, { lookAtProjects, localState }); };

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    [confirmedAt, sha, projects] = [NOW, 'a', []];
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    details.take.mockReset();
    resetCheckPlansForTests();
    details.takeCounts.mockReset().mockReturnValue(NONE);
    lookAtProjects.mockReset().mockImplementation(async () => ({ decisions, projects }) as unknown as ProjectLook);
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('writes one line for an hour with reads, and none for one without', async () => {
    start();
    for (let pulse = 0; pulse < 11; pulse += 1) {
      confirmedAt = Date.now();
      if (pulse === 5) sha = 'b';
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
    }
    expect(log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('the pulse asked 11 times about a repository, 10 would be left out (1 had news: o/r);');
    await vi.advanceTimersByTimeAsync(2 * LINE_MS);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('hands each decision to the plan of the details, null for a failed look, and says its counts', async () => {
    start();
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(details.take.mock.calls).toEqual([[decisions]]);
    lookAtProjects.mockRejectedValueOnce(new Error('no project list'));
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(details.take).toHaveBeenLastCalledWith(null);
    details.takeCounts.mockReturnValue({ turns: 2, nothingDue: 3, ciLeft: 1 });
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(details.take).toHaveBeenLastCalledWith(decisions);
    expect(log.mock.calls[0]![0]).toContain('details: 5 turns came round, 2 were used, 3 had nothing due; CI of main: 1 reads wait');
  });

  it('gives the plan of each repository to the reader, valid for 5 minutes; a failed look changes nothing (PAN-7683)', async () => {
    start();
    expect(checkPlanOf('O/R')).toBe('no-look-yet');
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(checkPlanOf('O/R')).toMatchObject({ kind: 'quiet', everyMs: 6 * HOUR });
    lookAtProjects.mockRejectedValue(new Error('no project list'));
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(checkPlanOf('o/r')).toMatchObject({ kind: 'quiet' });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(checkPlanOf('o/r')).toBe('not-known');
  });

  it('a look before the start gives it too, and never rejects', async () => {
    lookAtProjects.mockRejectedValueOnce(new Error('no project list'));
    await expect(lookAtCheckPlans({ lookAtProjects })).resolves.toBeUndefined();
    expect(checkPlanOf('o/r')).toBe('no-look-yet');
    await lookAtCheckPlans({ lookAtProjects });
    expect(checkPlanOf('o/r')).toMatchObject({ kind: 'quiet' });
  });

  it('tells the totals each minute which projects were not checked lately', async () => {
    projects = [{ key: 'fresh', gap: null }, { key: 'old', gap: 'old' }, { key: 'broken', gap: 'failed' }];
    const gaps = () => issueStateGaps(['fresh', 'old', 'broken'].map((key) => ({ key, config: {} })));
    start();
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(gaps()).toMatchObject({ old: [{ key: 'old' }], unreadable: [{ key: 'broken' }] });
    projects = [];
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(gaps()).toMatchObject({ old: [], unreadable: [] });
    resetIssueStatesKnownForTests();
  });

  it('a failed look is said once for each reason, and stops nothing', async () => {
    lookAtProjects.mockImplementation(async () => { throw new Error('no project list'); });
    start();
    await vi.advanceTimersByTimeAsync(5 * LOOK_MS);
    expect(warn.mock.calls).toEqual([['[check-plan] the plan could not be made: no project list']]);
    lookAtProjects.mockImplementation(async () => ({ decisions, projects }) as unknown as ProjectLook);
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('leaves resting projects out of the counts and the totals, and says how many there are (PAN-7684)', async () => {
    const line = new CheckComparison();
    expect(line.takeLine([], { ...NONE, turns: 1 }, 1)).toMatch(/quiet 0\. 1 project is asleep and was not checked\.$/);
    projects = [{ key: 'r', gap: 'old' }, { key: 'other', gap: 'old' }];
    setResting({ projects: ['r', 's'], repositories: ['O/R'], linear: false }, 2 * HOUR);
    details.takeCounts.mockReturnValue({ ...NONE, turns: 1 });
    start();
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(issueStateGaps(['r', 'other'].map((key) => ({ key, config: {} })))).toMatchObject({ old: [{ key: 'other' }] });
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(log.mock.calls[0]![0]).toContain('the pulse asked 0 times');
    expect(log.mock.calls[0]![0]).toContain('1 turns came round');
    expect(log.mock.calls[0]![0]).toMatch(/quiet 0\. 2 projects are asleep and were not checked\.$/);
    setResting(NOTHING_RESTS, 0);
    resetIssueStatesKnownForTests();
  });

  it('does nothing after the stop', async () => {
    start();
    stop();
    await vi.advanceTimersByTimeAsync(2 * LINE_MS);
    expect(lookAtProjects).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});
