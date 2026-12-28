import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../project-freshness.js', () => ({ sharedProjectLook: vi.fn() }));

import { checkPlanOf, resetCheckPlansForTests } from '../../../../lib/github-state/check-plans.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';
import { checkPlanLine, LINE_MS, LOOK_MS, lookAtCheckPlans, startCheckPlanLog } from '../check-plan-log.js';
import { issueStateGaps, resetIssueStatesKnownForTests } from '../issue-states-known.js';
import type { ProjectLook } from '../project-freshness.js';
import type { RepositoryDecisions } from '../repository-facts.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const NOT_ASKED = { requests: 0, whole: 0, short: 0, lateMs: 0 };
const NONE = { turns: 0, nothingDue: 0, ciLeft: 0 };

describe('checkPlanLine (PAN-7680, PAN-7683)', () => {
  const plan = { everyMs: 1 };
  const asked = { requests: 12, whole: 40, short: 300, lateMs: 4 * MINUTE };

  it('names the questions, how many were whole and short, and the longest delay', () => {
    expect(checkPlanLine([
      { ...plan, kind: 'work', reason: 'agent' }, { ...plan, kind: 'regular', reason: 'no-events' }, { ...plan, kind: 'regular', reason: 'starred' }, { ...plan, kind: 'quiet', reason: 'none' },
    ], asked, { turns: 14, nothingDue: 106, ciLeft: 9 })).toBe('[check-plan] last hour: 12 questions to GitHub about 340 repositories (40 whole, 300 short), at most 4 min late; '
      + "details: 120 turns came round, 14 were used, 106 had nothing due; CI of main: 9 reads wait for their project's turn. "
      + 'Now: work 1, open 0, regular 2 (1 only because no events arrive), quiet 1.');
  });

  it('says that nothing was asked when only turns came round, and nothing at all without either', () => {
    expect(checkPlanLine([], NOT_ASKED, { ...NONE, turns: 1 })).toContain('last hour: no question to GitHub; details: 1 turns came round');
    expect(checkPlanLine([], NOT_ASKED, NONE)).toBeNull();
    expect(checkPlanLine([], asked, NONE)).not.toBeNull();
  });

  it('says how many projects sleep, only when some do', () => {
    expect(checkPlanLine([], asked, NONE, 1)).toMatch(/quiet 0\. 1 project is asleep and was not checked\.$/);
    expect(checkPlanLine([], asked, NONE, 2)).toMatch(/quiet 0\. 2 projects are asleep and were not checked\.$/);
  });
});

describe('startCheckPlanLog (PAN-7680)', () => {
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;
  let stop = (): void => undefined;
  const takePulseCounts = vi.fn(() => NOT_ASKED);
  const decisions = {
    projects: new Map([['r', ['o/r']]]),
    repositories: new Map([['o/r', { facts: { eventsArrive: false }, plan: { kind: 'quiet', reason: 'none', everyMs: 6 * HOUR, dueAtMs: 0 } }]]),
  } as unknown as RepositoryDecisions;
  let projects: Array<{ key: string; gap: 'old' | 'failed' | null }>;
  const lookAtProjects = vi.fn(async () => ({ decisions, projects }) as unknown as ProjectLook);
  const details = { take: vi.fn(), takeCounts: vi.fn(() => NONE) };
  const start = () => { stop = startCheckPlanLog(details, { lookAtProjects, takePulseCounts }); };

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    projects = [];
    takePulseCounts.mockReset().mockReturnValue(NOT_ASKED);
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

  it('writes one line for an hour with questions, and none for one without', async () => {
    takePulseCounts.mockReturnValueOnce({ requests: 3, whole: 1, short: 2, lateMs: 0 });
    start();
    await vi.advanceTimersByTimeAsync(LINE_MS - MINUTE);
    expect(log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('last hour: 3 questions to GitHub about 3 repositories (1 whole, 2 short), at most 0 min late;');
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
    takePulseCounts.mockReturnValueOnce({ requests: 1, whole: 1, short: 0, lateMs: 0 });
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('leaves resting projects out of the counts and the totals, and says how many there are (PAN-7684)', async () => {
    projects = [{ key: 'r', gap: 'old' }, { key: 'other', gap: 'old' }];
    setResting({ projects: ['r', 's'], repositories: ['O/R'], linear: false }, 2 * HOUR);
    details.takeCounts.mockReturnValue({ ...NONE, turns: 1 });
    start();
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(issueStateGaps(['r', 'other'].map((key) => ({ key, config: {} })))).toMatchObject({ old: [{ key: 'other' }] });
    await vi.advanceTimersByTimeAsync(LINE_MS);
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
