/** PAN-7616: from journal entries and the derived state to the spans of an issue's steps. */
import type { DerivedIssueState } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { issueSpans, stepEntry, usualRounds, withDeliveryStart, type StepEntry } from '../issue-steps.js';

const T0 = Date.parse('2026-12-27T10:00:00.000Z');
const minute = (n: number) => T0 + n * 60_000;
const e = (n: number, type: string, data?: Record<string, unknown>): StepEntry => stepEntry({ at: new Date(minute(n)).toISOString(), type, data })!;
const APPROVED = { verdict: 'APPROVED' };
const CHANGES = { verdict: 'CHANGES_REQUESTED' };
/** `step from-to` in minutes. */
const read = (spans: ReturnType<typeof issueSpans>) => spans.map(({ step, from, to, includesMerge }) => (
  `${step} ${from === null ? '?' : (from - T0) / 60_000}-${to === undefined ? '' : (to - T0) / 60_000}${includesMerge ? ' +merge' : ''}`));

const pr = (over: object = {}) => ({ url: 'u', number: 7, reviewState: 'none', checks: 'pending', mergeable: true, ...over }) as DerivedIssueState['pr'];
const state = (name: DerivedIssueState['state'], over: Partial<DerivedIssueState> = {}): DerivedIssueState => ({ issueId: 'PAN-1', state: name, ...over });

/** Planned in 5 minutes, started at 7, two reviews, approved at 60. */
const approved = [
  e(0, 'planning.started'), e(5, 'planning.finalized'), e(7, 'handoff.started'), e(30, 'review.requested'), e(36, 'review.verdict', CHANGES),
  e(50, 'review.requested'), e(60, 'review.verdict', APPROVED),
];
const work = ['plan 0-5', 'start 5-7', 'build 7-30', 'review 30-36', 'build 36-50', 'review 50-60'];

describe('issueSpans', () => {
  it('gives every step of an issue with two review rounds', () => {
    const entries = [...approved, e(80, 'merge.completed', { checksPassedAt: minute(70) }), e(90, 'close-out.deploy-observed'), e(150, 'issue.done')];
    const all = [...work, 'tests 60-70', 'merge 70-80', 'restart 80-90', 'closing 90-150'];
    expect(read(issueSpans(entries))).toEqual(all);
    expect(read(issueSpans(entries, state('closed')))).toEqual(all);
    // The same entry comes from the event store and from the workspace, in any order.
    expect(read(issueSpans([...entries, ...entries].reverse()))).toEqual(all);
  });

  it('leaves the split of the tests to the moment they passed', () => {
    const merged = (passed: number) => read(issueSpans([...approved, e(80, 'merge.completed', { checksPassedAt: minute(passed) })])).slice(6);
    expect(merged(55)).toEqual(['merge 60-80', 'restart 80-']);
    expect(merged(60)).toEqual(['merge 60-80', 'restart 80-']);
    expect(merged(85)).toEqual(['tests 60-80', 'merge 80-80', 'restart 80-']);
  });

  it('keeps the wait for the merge in the tests when nobody knows when they passed', () => {
    const spans = issueSpans([...approved, e(80, 'merge.completed'), e(90, 'issue.done')]);
    expect(read(spans)).toEqual([...work, 'tests 60-80 +merge', 'closing 80-90']);
    const usual = usualRounds(Array.from({ length: 5 }, () => spans));
    expect(usual).not.toHaveProperty('tests');
    expect(usual).toHaveProperty('closing', 10 * 60_000);
  });

  it('does not end a review with a failed test, and counts the first merge only', () => {
    expect(stepEntry({ at: new Date(minute(55)).toISOString(), type: 'verification.failed' })).toBeNull();
    expect(read(issueSpans([...approved, e(80, 'merge.completed'), e(85, 'merge.completed'), e(86, 'review.requested')])).slice(-1)).toEqual(['restart 80-']);
  });

  it('drops the wait for a start when nobody wrote down that the work began', () => {
    const planned = [e(0, 'planning.started'), e(5, 'planning.finalized')];
    const reviews = [e(30, 'review.requested'), e(36, 'review.verdict', CHANGES), e(50, 'review.requested'), e(60, 'review.verdict', APPROVED)];
    expect(read(issueSpans([...planned, reviews[0]!]))).toEqual(['plan 0-5', 'review 30-']);
    expect(read(issueSpans([planned[0]!, reviews[0]!]))).toEqual(['review 30-']);
    expect(read(issueSpans([...planned, ...reviews, e(80, 'merge.completed')]))).toEqual(['plan 0-5', 'review 30-36', 'build 36-50', 'review 50-60', 'tests 60-80 +merge', 'restart 80-']);
    expect(read(issueSpans([...planned, e(80, 'merge.completed')]))).toEqual(['plan 0-5', 'restart 80-']);
  });

  it('does not know since when a review ran whose request was not written down', () => {
    const finalized = e(5, 'planning.finalized');
    expect(read(issueSpans([finalized, e(36, 'review.verdict', CHANGES), e(50, 'review.requested')]))).toEqual(['review ?-36', 'build 36-50', 'review 50-']);
    expect(read(issueSpans([finalized, e(36, 'review.approval-carried')]))).toEqual(['review ?-36', 'tests 36-']);
  });

  it('starts again after a reopen', () => {
    expect(read(issueSpans([...approved, e(80, 'merge.completed'), e(90, 'issue.done'), e(100, 'reopen.reset'), e(110, 'review.requested')]))).toEqual(['review 110-']);
  });

  it('has no present span for a closed issue', () => {
    expect(read(issueSpans(approved, state('closed')))).toEqual(work);
    expect(read(issueSpans(approved, state('parked')))).toEqual(work);
    expect(read(issueSpans(approved, state('working', { mergedSlice: { number: 1, url: 'u' } })))).toEqual(work);
  });
});

describe('the present span', () => {
  const present = (entries: StepEntry[], derived: DerivedIssueState) => read(issueSpans(entries, derived)).at(-1);

  it('is the second review while GitHub still says that changes are requested', () => {
    const again = approved.slice(0, 6);
    expect(present(again, state('changes-requested', { pr: pr({ reviewState: 'changes-requested' }) }))).toBe('review 50-');
    // Without branch protection GitHub never says that changes are requested.
    expect(present(approved.slice(0, 5), state('in-review', { pr: pr() }))).toBe('build 36-');
  });

  it('has no known begin when the journal and the derived state disagree otherwise', () => {
    expect(read(issueSpans(approved, state('in-review', { pr: pr() })))).toEqual([...work, 'review ?-']);
    expect(present(approved.slice(0, 4), state('merged'))).toBe('closing ?-');
    expect(present(approved.slice(0, 2), state('working'))).toBe('build ?-');
    expect(present([], state('changes-requested'))).toBe('build ?-');
    expect(present([], state('planned'))).toBe('start ?-');
    expect(present(approved.slice(0, 4), state('in-review', { pr: pr({ approvedAtHead: true }) }))).toBe('tests ?-');
  });

  it('is the plan while a planner is live', () => {
    expect(present([e(0, 'planning.started')], state('working', { plan: 'planning' }))).toBe('plan 0-');
    expect(present([e(0, 'planning.started'), e(5, 'planning.finalized')], state('planned'))).toBe('start 5-');
  });

  it('goes from the tests to the merge when the tests passed', () => {
    const approvedPr = (over = {}) => state('in-review', { pr: pr({ approvedAtHead: true, ...over }) });
    expect(present(approved, approvedPr({ checksLeft: 2 }))).toBe('tests 60-');
    expect(read(issueSpans(approved, approvedPr({ checksPassedAt: minute(70) }))).slice(6)).toEqual(['tests 60-70', 'merge 70-']);
    expect(read(issueSpans(approved, approvedPr({ checksPassedAt: minute(40) }))).slice(6)).toEqual(['merge 60-']);
    expect(present(approved, state('ready', { pr: pr({ approvedAtHead: true }) }))).toBe('tests 60- +merge');
  });

  it('is the wait to close when nothing has to restart', () => {
    const merged = [...approved, e(80, 'merge.completed')];
    const closeOut = (status: 'not-live' | 'scheduled') => state('merged', { closeOut: { status } });
    expect(present(merged, closeOut('not-live'))).toBe('restart 80-');
    expect(present(merged, closeOut('scheduled'))).toBe('closing 80-');
    expect(present(merged, state('merged'))).toBe('restart 80-');
    const live = [...merged, e(90, 'close-out.deploy-observed')];
    expect(present(live, closeOut('scheduled'))).toBe('closing 90-');
    expect(present(live, state('merged'))).toBe('closing 90-');
  });
});

describe('withDeliveryStart', () => {
  const start = { way: 'pipeline' as const, startedAt: minute(0), workStartedAt: minute(10), openedAt: minute(25) };
  const spans = issueSpans([e(30, 'review.requested'), e(40, 'merge.completed'), e(50, 'issue.done')]);

  it('adds what lies before the first span', () => {
    expect(read(withDeliveryStart(spans, [start]))).toEqual(['plan 0-10', 'build 10-25', 'review 30-40', 'closing 40-50']);
    expect(read(withDeliveryStart(spans, [{ ...start, way: 'conversation' }])).slice(0, 1)).toEqual(['build 0-25']);
    expect(read(withDeliveryStart(spans, [{ ...start, openedAt: minute(35) }])).slice(1, 2)).toEqual(['build 10-30']);
  });

  it('adds the first build after the plan, also before a second round', () => {
    const merged = issueSpans([
      e(0, 'planning.started'), e(5, 'planning.finalized'), e(30, 'review.requested'), e(36, 'review.verdict', CHANGES), e(50, 'review.requested'), e(60, 'merge.completed'),
    ]);
    const rest = ['review 30-36', 'build 36-50', 'review 50-60', 'restart 60-'];
    expect(read(withDeliveryStart(merged, [start]))).toEqual(['plan 0-5', 'start 5-10', 'build 10-25', ...rest]);
    // A conversation that planned and then built: its work began with the plan.
    expect(read(withDeliveryStart(merged, [{ ...start, way: 'conversation' }]))).toEqual(['plan 0-5', 'build 5-25', ...rest]);
    expect(withDeliveryStart(merged, [{ ...start, workStartedAt: null }])).toEqual(merged);
  });

  it('adds nothing that is not known, or that belongs to a later pull request', () => {
    expect(withDeliveryStart(spans, [])).toEqual(spans);
    expect(withDeliveryStart(spans, [{ ...start, workStartedAt: null }])).toEqual(spans);
    expect(withDeliveryStart(spans, [{ ...start, startedAt: minute(45) }])).toEqual(spans);
    const built = issueSpans([e(5, 'handoff.started'), e(30, 'review.requested')]);
    expect(withDeliveryStart(built, [start])).toEqual(built);
  });
});

describe('usualRounds', () => {
  const issue = (minutes: number) => issueSpans([e(0, 'review.requested'), e(minutes, 'review.verdict', APPROVED), e(100, 'merge.completed'), e(200, 'issue.done')]);

  it('is the median of at least 5 rounds', () => {
    expect(usualRounds([9, 3, 40, 12].map(issue))).toEqual({});
    expect(usualRounds([9, 3, 40, 12, 10].map(issue)).review).toBe(10 * 60_000);
    expect(usualRounds([9, 3, 40, 12, 10, 20].map(issue)).review).toBe(11 * 60_000);
  });

  it('counts merged issues only', () => {
    const open = issueSpans([e(0, 'review.requested'), e(5, 'review.verdict', APPROVED)]);
    expect(usualRounds(Array.from({ length: 9 }, () => open))).toEqual({});
  });
});
