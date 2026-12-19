import { describe, expect, it } from 'vitest';

import { CI_NEVER_STARTED_MS, ciWaitOutcome, prWaitOutcome, type CiJudgement } from '../predicates.js';

type Pr = Parameters<typeof prWaitOutcome>[1];
const pr = (overrides: Partial<Pr> = {}): Pr => ({ state: 'open', checks: 'pending', reviewState: 'none', mergeable: null, ...overrides });

const NOW = Date.parse('2026-12-19T17:00:00.000Z');
const MIN = 60_000;
const ci = (overrides: Partial<CiJudgement> = {}): CiJudgement => ({
  sha: 'a', ciSuites: [], firstSeenAt: NOW - 30 * MIN, head: null, confirmed: true, hasCiWorkflow: true, ...overrides,
});
const suite = (status: string, conclusion: string | null = null, id = 1) => ({ id, workflow: '.github/workflows/ci.yml', status, conclusion });

describe('prWaitOutcome (PAN-6698 D-9)', () => {
  it.each([
    ['checks', pr({ checks: 'green' }), { outcome: 'success', reason: 'checks-green' }],
    ['checks', pr({ checks: 'red' }), { outcome: 'failure', reason: 'checks-red' }],
    ['checks', pr(), null],
    ['checks', pr({ state: 'closed', checks: 'green' }), { outcome: 'failure', reason: 'closed-unmerged' }],
    ['checks', pr({ state: 'merged' }), { outcome: 'failure', reason: 'merged' }],
    ['checks', pr({ state: 'merged', checks: 'green' }), { outcome: 'success', reason: 'checks-green' }],
    ['review', pr({ reviewState: 'approved' }), { outcome: 'success', reason: 'approved' }],
    ['review', pr({ reviewState: 'changes-requested' }), { outcome: 'failure', reason: 'changes-requested' }],
    ['review', pr({ reviewState: 'review-requested' }), null],
    ['review', pr({ state: 'closed', reviewState: 'approved' }), { outcome: 'failure', reason: 'closed-unmerged' }],
    ['merged', pr({ state: 'merged' }), { outcome: 'success', reason: 'merged' }],
    ['merged', pr({ state: 'closed' }), { outcome: 'failure', reason: 'closed-unmerged' }],
    ['merged', pr({ checks: 'red' }), null],
    ['mergeable', pr({ mergeable: true }), { outcome: 'success', reason: 'mergeable' }],
    ['mergeable', pr({ mergeable: false }), { outcome: 'failure', reason: 'conflicting' }],
    ['mergeable', pr(), null],
    ['mergeable', pr({ state: 'closed', mergeable: true }), { outcome: 'failure', reason: 'closed-unmerged' }],
  ] as const)('%s on %o', (until, snapshot, expected) => {
    expect(prWaitOutcome(until, snapshot)).toEqual(expected);
  });

  it('a checks wait goes on when a push replaces a green head with a pending one', () => {
    expect(prWaitOutcome('checks', pr({ checks: 'pending' }))).toBeNull();
    expect(prWaitOutcome('checks', pr({ checks: 'green' }))?.outcome).toBe('success');
  });
});

describe('ciWaitOutcome (PAN-6698 D-9)', () => {
  it.each(['success', 'neutral', 'skipped'])('a completed CI suite with %s is success', (conclusion) => {
    expect(ciWaitOutcome(ci({ ciSuites: [suite('completed', conclusion)] }), NOW)).toEqual({ outcome: 'success', reason: 'ci-success' });
  });

  it.each(['failure', 'timed_out', 'action_required', 'startup_failure'])('a completed CI suite with %s is failure', (conclusion) => {
    expect(ciWaitOutcome(ci({ ciSuites: [suite('completed', conclusion)] }), NOW)).toEqual({ outcome: 'failure', reason: 'ci-failure' });
  });

  it('goes on while CI is queued, running, or has not started', () => {
    for (const ciSuites of [[suite('queued')], [suite('in_progress')], [suite('completed', 'success'), suite('in_progress')], []]) {
      expect(ciWaitOutcome(ci({ ciSuites }), NOW)).toBeNull();
    }
  });

  it('an older commit whose run was cancelled for a newer head is superseded and names that head', () => {
    const judged = ci({ ciSuites: [suite('completed', 'cancelled')], head: { sha: 'b', firstSeenAt: NOW - MIN } });
    expect(ciWaitOutcome(judged, NOW)).toEqual({ outcome: 'superseded', reason: 'ci-superseded', supersededBy: 'b' });
  });

  it('an older commit that still finished keeps its own verdict', () => {
    const head = { sha: 'b', firstSeenAt: NOW - MIN };
    expect(ciWaitOutcome(ci({ ciSuites: [suite('completed', 'success')], head }), NOW)?.outcome).toBe('success');
    expect(ciWaitOutcome(ci({ ciSuites: [suite('completed', 'failure')], head }), NOW)?.outcome).toBe('failure');
  });

  it.each(['cancelled', 'stale'])('a %s head is no verdict: the wait goes on until a re-run gives one (PAN-6339)', (conclusion) => {
    const head = { sha: 'a', firstSeenAt: NOW - 30 * MIN };
    const judge = (...ciSuites: ReturnType<typeof suite>[]) => ciWaitOutcome(ci({ ciSuites, head }), NOW);
    expect(judge(suite('completed', conclusion))).toBeNull();
    expect(judge(suite('completed', conclusion), suite('in_progress', null, 2))).toBeNull();
    expect(judge(suite('completed', conclusion), suite('completed', 'success', 2))?.outcome).toBe('success');
    expect(judge(suite('completed', conclusion), suite('completed', 'failure', 2))?.outcome).toBe('failure');
    // The newest run is the cancelled one, so the older success does not stand for it.
    expect(judge(suite('completed', 'success'), suite('completed', conclusion, 2))).toBeNull();
  });

  it('a commit whose CI never started is superseded ten minutes after a newer head started', () => {
    const at = (ageMs: number) => ciWaitOutcome(ci({ head: { sha: 'b', firstSeenAt: NOW - ageMs } }), NOW);
    expect(at(CI_NEVER_STARTED_MS - 1)).toBeNull();
    expect(at(CI_NEVER_STARTED_MS)).toEqual({ outcome: 'superseded', reason: 'ci-superseded', supersededBy: 'b' });
  });

  it('an older head never supersedes a commit that was just merged', () => {
    const judged = ci({ firstSeenAt: NOW - MIN, head: { sha: 'old', firstSeenAt: NOW - 60 * MIN } });
    expect(ciWaitOutcome(judged, NOW)).toBeNull();
  });

  it('without a CI workflow, success needs a read made after the suites finished', () => {
    const judged = ci({ hasCiWorkflow: false, ciSuites: [suite('completed', 'success')] });
    expect(ciWaitOutcome({ ...judged, confirmed: false }, NOW)).toBeNull();
    expect(ciWaitOutcome(judged, NOW)?.outcome).toBe('success');
  });
});
