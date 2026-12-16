/**
 * PAN-6523: trial manifest assignment and validation (D-10), and the trial
 * scorecard's decision rule, protocol checks and observation window (D-8,
 * D-9, D-11).
 */
import { describe, expect, it } from 'vitest';
import type { DeliveryAttempt, DeliveryCost } from '@overdeck/contracts';

import {
  createTrialManifest,
  formatScorecard,
  scoreTrial,
  validateTrialManifest,
  type TrialAssignment,
  type TrialCandidate,
  type TrialManifest,
  type TrialObservation,
} from '../factory-pilot/trial.js';

const PROJECTS = ['overdeck', 'krux'];
const SEED = 6523;

function candidate(issueId: string, complexity: TrialCandidate['complexity'], projectKey = 'overdeck'): TrialCandidate {
  return { issueId, projectKey, complexity };
}

function evenBlockCandidates(): TrialCandidate[] {
  const trivial = Array.from({ length: 8 }, (_, i) => candidate(`TRIV-${i}`, 'trivial'));
  const simple = Array.from({ length: 6 }, (_, i) => candidate(`SIMP-${i}`, 'simple'));
  const medium = Array.from({ length: 6 }, (_, i) => candidate(`MED-${i}`, 'medium'));
  return [...trivial, ...simple, ...medium];
}

describe('createTrialManifest', () => {
  it('is deterministic for the same seed and splits every block evenly into 10 factory / 10 control', () => {
    const candidates = evenBlockCandidates();

    const first = createTrialManifest({ candidates, projects: PROJECTS, costCapUsd: 500 }, SEED);
    const second = createTrialManifest({ candidates, projects: PROJECTS, costCapUsd: 500 }, SEED);

    expect(first).toEqual(second);
    if (!first.ok) throw new Error('expected an ok manifest');

    const { assignments } = first.manifest;
    expect(assignments.filter((a) => a.arm === 'factory')).toHaveLength(10);
    expect(assignments.filter((a) => a.arm === 'control')).toHaveLength(10);

    for (const complexity of ['trivial', 'simple', 'medium'] as const) {
      const block = assignments.filter((a) => a.complexity === complexity);
      const factoryInBlock = block.filter((a) => a.arm === 'factory').length;
      expect(factoryInBlock).toBe(block.length / 2);
    }
  });

  it('refuses malformed input with the matching reason, checked in order', () => {
    const candidates = evenBlockCandidates();

    const wrongCount = createTrialManifest({ candidates: candidates.slice(1), projects: PROJECTS, costCapUsd: 500 }, SEED);
    expect(wrongCount).toEqual({ ok: false, reason: 'wrong-count' });

    const duplicateIssue = [...candidates.slice(0, 19), { ...candidates[0]! }];
    expect(createTrialManifest({ candidates: duplicateIssue, projects: PROJECTS, costCapUsd: 500 }, SEED)).toEqual({
      ok: false,
      reason: 'duplicate-issue',
    });

    const notOptedIn = candidates.map((c, i) => (i === 0 ? { ...c, projectKey: 'unregistered-project' } : c));
    expect(createTrialManifest({ candidates: notOptedIn, projects: PROJECTS, costCapUsd: 500 }, SEED)).toEqual({
      ok: false,
      reason: 'not-opted-in',
    });

    const notLowRisk = candidates.map((c, i) => (i === 0 ? { ...c, complexity: 'epic' as unknown as TrialCandidate['complexity'] } : c));
    expect(createTrialManifest({ candidates: notLowRisk, projects: PROJECTS, costCapUsd: 500 }, SEED)).toEqual({
      ok: false,
      reason: 'not-low-risk',
    });

    const oddBlock = [
      ...Array.from({ length: 9 }, (_, i) => candidate(`TRIV-${i}`, 'trivial')),
      ...Array.from({ length: 6 }, (_, i) => candidate(`SIMP-${i}`, 'simple')),
      ...Array.from({ length: 5 }, (_, i) => candidate(`MED-${i}`, 'medium')),
    ];
    expect(oddBlock).toHaveLength(20);
    expect(createTrialManifest({ candidates: oddBlock, projects: PROJECTS, costCapUsd: 500 }, SEED)).toEqual({
      ok: false,
      reason: 'odd-block',
    });
  });
});

describe('validateTrialManifest', () => {
  it('rejects an uneven arm split or a wrong version as malformed', () => {
    const created = createTrialManifest({ candidates: evenBlockCandidates(), projects: PROJECTS, costCapUsd: 500 }, SEED);
    if (!created.ok) throw new Error('expected an ok manifest');

    const unevenAssignments = [...created.manifest.assignments];
    const firstControlIndex = unevenAssignments.findIndex((a) => a.arm === 'control');
    unevenAssignments[firstControlIndex] = { ...unevenAssignments[firstControlIndex]!, arm: 'factory' };

    expect(validateTrialManifest({ ...created.manifest, assignments: unevenAssignments })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(validateTrialManifest({ ...created.manifest, v: 2 })).toEqual({ ok: false, reason: 'malformed' });
  });
});

const DEFAULT_COST: DeliveryCost = { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 };

function assignment(issueId: string, arm: TrialAssignment['arm']): TrialAssignment {
  return { issueId, projectKey: 'overdeck', complexity: 'trivial', arm };
}

function buildManifest(assignments: TrialAssignment[], costCapUsd = 1000): TrialManifest {
  return { v: 1, seed: SEED, projects: PROJECTS, costCapUsd, windowDays: 7, assignments };
}

function makeAttempt(overrides: Partial<DeliveryAttempt> & { issueId: string }): DeliveryAttempt {
  return {
    projectKey: 'overdeck',
    workflow: 'unpinned',
    environment: null,
    requestedAt: null,
    firstActivityAt: 0,
    lastActivityAt: 0,
    mergedAt: null,
    outcome: 'verified',
    firstVerdict: 'APPROVED',
    reviewRuns: 1,
    interventions: null,
    reviewMinutes: null,
    reopensAfterMerge: null,
    regressions: null,
    rollbacks: null,
    cost: DEFAULT_COST,
    ...overrides,
  };
}

describe('scoreTrial', () => {
  it('a critical escape on any observed assignment stops the trial regardless of other measures', () => {
    const manifest = buildManifest([assignment('F1', 'factory'), assignment('C1', 'control')]);
    const now = 1_000_000_000;
    const mergedAt = now - 10 * 86_400_000;
    const attempts = [
      makeAttempt({ issueId: 'F1', mergedAt, reviewMinutes: 10, cost: { ...DEFAULT_COST, cashUsd: 1 } }),
      makeAttempt({ issueId: 'C1', mergedAt, reviewMinutes: 50, cost: { ...DEFAULT_COST, cashUsd: 1 } }),
    ];
    const observations: TrialObservation[] = [
      { issueId: 'F1', criticalEscape: true },
      { issueId: 'C1', reviewRecordedAt: 1, evidenceRevealedAt: 2 },
    ];

    expect(scoreTrial(manifest, attempts, observations, now).decision).toBe('stopped');
  });

  it('applies the seven-day observation window and keeps a cancelled attempt observed with its effort and cost', () => {
    const manifest = buildManifest([assignment('SIX', 'factory'), assignment('SEVEN', 'control'), assignment('CANCELLED', 'factory')]);
    const now = 1_000_000_000;
    const attempts = [
      makeAttempt({ issueId: 'SIX', mergedAt: now - 6 * 86_400_000, reviewMinutes: 10, cost: DEFAULT_COST }),
      makeAttempt({ issueId: 'SEVEN', mergedAt: now - 7 * 86_400_000, reviewMinutes: 10, cost: DEFAULT_COST }),
      makeAttempt({ issueId: 'CANCELLED', outcome: 'cancelled', mergedAt: null, reviewMinutes: 5, cost: { ...DEFAULT_COST, cashUsd: 2 } }),
    ];

    const scorecard = scoreTrial(manifest, attempts, [], now);

    expect(scorecard.pending).toEqual(['SIX']);
    expect(scorecard.arms.control.observed).toBe(1);
    expect(scorecard.arms.factory.observed).toBe(1);
    expect(scorecard.arms.factory.totalCostUsd).toBe(2);
  });

  function buildBalancedTrial(factoryReviewMinutes: number) {
    const factoryIds = Array.from({ length: 10 }, (_, i) => `FAC-${i}`);
    const controlIds = Array.from({ length: 10 }, (_, i) => `CTRL-${i}`);
    const manifest = buildManifest(
      [...factoryIds.map((id) => assignment(id, 'factory')), ...controlIds.map((id) => assignment(id, 'control'))],
      200,
    );
    const now = 1_000_000_000;
    const mergedAt = now - 10 * 86_400_000;
    const attempts = [
      ...factoryIds.map((id) => makeAttempt({ issueId: id, mergedAt, reviewMinutes: factoryReviewMinutes, cost: { ...DEFAULT_COST, cashUsd: 5 } })),
      ...controlIds.map((id) => makeAttempt({ issueId: id, mergedAt, reviewMinutes: 100, cost: { ...DEFAULT_COST, cashUsd: 5 } })),
    ];
    // D-9: expand/hold both require an explicit true/false criticalEscape on every observed
    // assignment, not just the control arm's review-before-reveal observation.
    const observations: TrialObservation[] = [
      ...controlIds.map((id) => ({ issueId: id, reviewRecordedAt: 1, evidenceRevealedAt: 2, criticalEscape: false })),
      ...factoryIds.map((id) => ({ issueId: id, criticalEscape: false })),
    ];
    return { manifest, attempts, observations, now };
  }

  it('expands at exactly 80% of the control median review effort and holds at 81%', () => {
    const expandCase = buildBalancedTrial(80);
    expect(scoreTrial(expandCase.manifest, expandCase.attempts, expandCase.observations, expandCase.now).decision).toBe('expand');

    const holdCase = buildBalancedTrial(81);
    expect(scoreTrial(holdCase.manifest, holdCase.attempts, holdCase.observations, holdCase.now).decision).toBe('hold');
  });

  it('a missing escape flag on any observed assignment is unknown, never a silent false, and blocks expansion', () => {
    const expandCase = buildBalancedTrial(80);
    expect(scoreTrial(expandCase.manifest, expandCase.attempts, expandCase.observations, expandCase.now).decision).toBe('expand');

    // Drop the explicit criticalEscape: false from one otherwise-expand-eligible observation:
    // the assignment is still fully observed (review effort, cost), but its escape state is now
    // unknown, which must force insufficient-data rather than being treated as "no escape".
    const { criticalEscape: _unused, ...unknownObservation } = expandCase.observations[0]!;
    const observationsWithUnknownEscape = [unknownObservation, ...expandCase.observations.slice(1)];
    expect(scoreTrial(expandCase.manifest, expandCase.attempts, observationsWithUnknownEscape, expandCase.now).decision).toBe('insufficient-data');
  });

  it('records protocol violations and forces insufficient-data', () => {
    const manifest = buildManifest([assignment('CTRL-BAD', 'control'), assignment('REL-BAD', 'factory')]);
    const now = 1_000_000_000;
    const mergedAt = now - 10 * 86_400_000;
    const attempts = [
      makeAttempt({ issueId: 'CTRL-BAD', mergedAt, reviewMinutes: 10, cost: DEFAULT_COST }),
      makeAttempt({ issueId: 'REL-BAD', mergedAt, reviewMinutes: 10, cost: DEFAULT_COST }),
    ];
    const observations: TrialObservation[] = [
      { issueId: 'CTRL-BAD', reviewRecordedAt: 5, evidenceRevealedAt: 2 },
      { issueId: 'REL-BAD', releasedAt: 100 },
    ];

    const scorecard = scoreTrial(manifest, attempts, observations, now);

    expect(scorecard.violations).toEqual(
      expect.arrayContaining([
        { issueId: 'CTRL-BAD', rule: 'review-before-reveal' },
        { issueId: 'REL-BAD', rule: 'safety-before-release' },
      ]),
    );
    expect(scorecard.decision).toBe('insufficient-data');
  });
});

describe('formatScorecard', () => {
  it('reports no effectiveness claim when nothing has been observed', () => {
    const manifest = buildManifest([assignment('F1', 'factory'), assignment('C1', 'control')]);
    const scorecard = scoreTrial(manifest, [], [], 1_000_000_000);

    expect(scorecard.decision).toBe('insufficient-data');

    const formatted = formatScorecard(scorecard);
    expect(formatted).toContain('Decision: insufficient-data');
    expect(formatted).toContain('No effectiveness claim: no observed trial data.');
  });
});
