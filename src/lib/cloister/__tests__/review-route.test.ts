import { describe, expect, it } from 'vitest';

import { describeReviewRoute, reviewRouteRoles, reviewRouteRule, type ReviewRouteCost, type ReviewRouteMode, type ReviewRouteRuleInput, type ReviewRouteView } from '../review-route.js';

const LANES = ['security', 'correctness', 'performance', 'requirements'];

describe('reviewRouteRule (PAN-7867)', () => {
  const project = { source: 'project', mode: 'full' } as const;
  const global = { source: 'global', mode: 'full' } as const;

  it.each<[string, ReviewRouteRuleInput]>([
    ['deft', { mode: 'deft', configured: null }],
    ['strike', { mode: 'quick', reviewKind: 'strike', configured: null }],
    ['request', { mode: 'full', requestedMode: 'full', configured: null }],
    ['project-config', { mode: 'full', configured: project }],
    ['global-config', { mode: 'full', configured: global }],
    ['default', { mode: 'quick', configured: null }],
    ['unknown', { mode: 'full', configured: null }],
  ])('names the rule %s', (rule, input) => {
    expect(reviewRouteRule(input)).toBe(rule);
  });

  it('takes the first rule that matches', () => {
    // Deft before a strike, a strike before the mode it carries, a request before the files.
    expect(reviewRouteRule({ mode: 'deft', reviewKind: 'strike', requestedMode: 'quick', configured: project })).toBe('deft');
    expect(reviewRouteRule({ mode: 'quick', reviewKind: 'strike', requestedMode: 'quick', configured: project })).toBe('strike');
    expect(reviewRouteRule({ mode: 'full', reviewKind: 'feature', requestedMode: 'full', configured: project })).toBe('request');
  });

  it('is unknown when the file that sets a mode sets another one than the mode that runs', () => {
    expect(reviewRouteRule({ mode: 'quick', configured: project })).toBe('unknown');
    expect(reviewRouteRule({ mode: 'none', configured: global })).toBe('unknown');
  });
});

describe('reviewRouteRoles (PAN-7867)', () => {
  it('chooses the reviewers each mode runs and skips every other role', () => {
    expect(reviewRouteRoles('quick')).toEqual({ chosen: ['combined'], skipped: [...LANES, 'synthesis'] });
    expect(reviewRouteRoles('full')).toEqual({ chosen: [...LANES, 'synthesis'], skipped: ['combined'] });
    for (const mode of ['none', 'deft'] as const) {
      expect(reviewRouteRoles(mode)).toEqual({ chosen: [], skipped: ['combined', ...LANES, 'synthesis'] });
    }
  });
});

describe('describeReviewRoute (PAN-7867)', () => {
  const MIN = 60_000;
  const cost = (change: Partial<ReviewRouteCost> = {}): ReviewRouteCost => ({ billedUsd: 1.34, coveredUsd: 0, unpricedCalls: 0, rolesWithoutUsage: [], ...change });
  const view = (mode: ReviewRouteMode, change: Partial<ReviewRouteView> = {}): ReviewRouteView => {
    const { chosen, skipped } = reviewRouteRoles(mode);
    return {
      id: 1, issueId: 'PAN-1', runId: 'run', commitRef: `1a2b3c4d${'0'.repeat(32)}`, mode, rule: 'default', policyVersion: 1,
      chosenRoles: chosen, skippedRoles: skipped, planItems: [], decidedAt: 0, outcome: null, elapsedMs: null, superseded: false, cost: cost(), ...change,
    };
  };
  const done = (mode: 'quick' | 'full', minutes: number, change: Partial<ReviewRouteView> = {}, missing: string[] = []): ReviewRouteView => view(mode, {
    outcome: {
      verdict: 'APPROVED', reviewerDoneAt: minutes * MIN, verdictAt: minutes * MIN, prUrl: null,
      reports: reviewRouteRoles(mode).chosen.map((role) => (missing.includes(role) ? { role, sha256: null, bytes: null } : { role, sha256: 'x', bytes: 1 })),
    },
    ...change,
  });

  it.each<[string, ReviewRouteView, string]>([
    ['quick', done('quick', 1), 'Review route: quick, one reviewer for correctness, security, performance and requirements, at 1a2b3c4d. Why: nothing sets roles.review.mode, so the default applies. Skipped: the four separate reviewers and the synthesis. Policy 1.'],
    ['full', done('full', 1, { rule: 'request' }), 'Review route: full, four reviewers (security, correctness, performance, requirements) and a synthesis, at 1a2b3c4d. Why: this mode was chosen for this run. Skipped: the combined reviewer. Policy 1.'],
    ['none', view('none', { rule: 'global-config' }), 'Review route: none, no AI review, at 1a2b3c4d. Why: config.yaml sets roles.review.mode. Skipped: every reviewer. Policy 1.'],
    ['deft', view('deft', { rule: 'deft' }), 'Review route: Deft reviews this issue. Why: the issue runs on Deft. Skipped: every Overdeck reviewer. Policy 1.'],
  ])('says what a %s route is and why', (_mode, record, sentence) => {
    expect(describeReviewRoute(record).decision).toBe(sentence);
  });

  it('has its own reason for every rule', () => {
    const why = (['strike', 'project-config', 'unknown'] as const).map((rule) => /Why: (.*?)\. Skipped/.exec(describeReviewRoute(view('quick', { rule })).decision)![1]);
    expect(why).toEqual([
      'a strike pull request always gets a quick review',
      'the project config file sets roles.review.mode',
      'Overdeck could not tell which setting chose it',
    ]);
  });

  it('leaves out a commit that is not one plain SHA', () => {
    for (const commitRef of [null, `fe@${'a'.repeat(40)} api@${'b'.repeat(40)}`]) {
      expect(describeReviewRoute(view('none', { commitRef })).decision).toContain('Review route: none, no AI review. Why:');
    }
  });

  it('names the plan items, and says when there is no verdict', () => {
    expect(describeReviewRoute(view('quick', { planItems: ['a', 'b'] }))).toEqual({ decision: expect.stringMatching(/Policy 1\. Plan items: a, b\. No verdict yet\.$/), outcome: null });
    expect(describeReviewRoute(view('full', { superseded: true })).decision).toMatch(/Policy 1\. No verdict was recorded\.$/);
    // Nobody waits for a verdict of a dispatch without a reviewer.
    expect(describeReviewRoute(view('none', { superseded: true })).decision).toMatch(/Policy 1\.$/);
  });

  it('says how the review ended and how long it took', () => {
    const rejected = done('quick', 12);
    rejected.outcome!.verdict = 'CHANGES_REQUESTED';
    expect(describeReviewRoute(rejected).outcome).toBe('Quick review: changes requested after 12 min. Cost: $1.34.');
    expect(describeReviewRoute(done('full', 64)).outcome).toBe('Full review: approved after 1 h 4 min. Cost: $1.34.');
    expect(describeReviewRoute(done('full', 120)).outcome).toContain('after 2 h.');
    expect(describeReviewRoute(done('full', 0.2)).outcome).toContain('after less than 1 min.');
  });

  it('names the reports that are missing', () => {
    expect(describeReviewRoute(done('full', 5, {}, ['performance'])).outcome).toBe('Full review: approved after 5 min. Cost: $1.34. Reports missing: performance.');
  });

  it.each<[string, Partial<ReviewRouteCost>]>([
    ['Cost: $1.34, and $2.10 covered by a subscription.', { coveredUsd: 2.1 }],
    ['Cost: $2.10, covered by a subscription.', { billedUsd: 0, coveredUsd: 2.1 }],
    ['Cost: at least $1.34 (no usage recorded for performance; 3 calls have no price).', { rolesWithoutUsage: ['performance'], unpricedCalls: 3 }],
    ['Cost: at least $2.10, covered by a subscription (1 call has no price).', { billedUsd: 0, coveredUsd: 2.1, unpricedCalls: 1 }],
    ['Cost: not known (no usage recorded for the reviewers).', { billedUsd: null, coveredUsd: null, rolesWithoutUsage: reviewRouteRoles('full').chosen }],
    ['Cost: not known (3 calls have no price).', { billedUsd: null, coveredUsd: null, unpricedCalls: 3 }],
  ])('%s', (sentence, change) => {
    expect(describeReviewRoute(done('full', 5, { cost: cost(change) })).outcome).toBe(`Full review: approved after 5 min. ${sentence}`);
  });
});
