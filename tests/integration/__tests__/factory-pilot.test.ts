/**
 * PAN-6523: contract-only tests for the pilot harness (stub slices), plus the
 * full pilot run (AC-1, AC-2) over every real provider slice and the
 * synthetic trial. See docs/PIPELINE-GATES.md, "Software factory pilot
 * (PAN-6523)".
 */
import { writeFile } from 'node:fs/promises';

import type { DeliveryAttempt, DeliveryCost } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { formatPilotReport, redactionSentinel, runFactoryPilot, type PilotSlice, type SliceOutcome } from '../factory-pilot.js';
import { budgetsSlice } from '../factory-pilot/budgets.js';
import { channelsSlice } from '../factory-pilot/channels.js';
import { evidenceSlice } from '../factory-pilot/evidence.js';
import { githubSlice } from '../factory-pilot/github.js';
import { jiraSlice } from '../factory-pilot/jira.js';
import { linearSlice } from '../factory-pilot/linear.js';
import { ownershipSlice } from '../factory-pilot/ownership.js';
import { rallySlice } from '../factory-pilot/rally.js';
import { releaseSlice } from '../factory-pilot/release.js';
import { createTrialManifest, scoreTrial, type TrialCandidate } from '../factory-pilot/trial.js';

const HEAD = 'cccc333300000000000000000000000000000000';

function stubSlice(name: string, outcome: SliceOutcome): PilotSlice {
  return { name, run: async () => outcome };
}

describe('runFactoryPilot', () => {
  it('stub slice that throws is recorded as slice-threw', async () => {
    const throwing: PilotSlice = {
      name: 'throws',
      run: async () => {
        throw new TypeError('synthetic failure');
      },
    };
    const clean = stubSlice('clean', {
      slice: 'clean',
      enabled: [{ name: 'runs-fine', status: 'pass' }],
      disabled: [],
      sideEffects: {},
    });

    const report = await runFactoryPilot([throwing, clean], null, { head: HEAD, now: 0 });

    expect(report.slices).toHaveLength(2);
    expect(report.slices[0]).toEqual({
      slice: 'throws',
      enabled: [{ name: 'slice-threw', status: 'fail', detail: 'TypeError' }],
      disabled: [],
      sideEffects: {},
    });
    expect(report.slices[1]?.enabled).toEqual([{ name: 'runs-fine', status: 'pass' }]);
    expect(report.observed).toEqual({ pass: 1, fail: 1 });
  });

  it('pending checks are listed apart from observed counts', async () => {
    const slices = [
      stubSlice('alpha', {
        slice: 'alpha',
        enabled: [
          { name: 'ok-check', status: 'pass' },
          { name: 'broken-check', status: 'fail' },
        ],
        disabled: [{ name: 'alpha-pending', status: 'pending' }],
        sideEffects: {},
      }),
      stubSlice('beta', {
        slice: 'beta',
        enabled: [{ name: 'beta-pending', status: 'pending' }],
        disabled: [{ name: 'beta-ok', status: 'pass' }],
        sideEffects: {},
      }),
    ];

    const report = await runFactoryPilot(slices, null, { head: HEAD, now: 0 });

    expect(report.observed).toEqual({ pass: 2, fail: 1 });
    expect(report.pending).toEqual([
      { slice: 'alpha', check: 'alpha-pending' },
      { slice: 'beta', check: 'beta-pending' },
    ]);
  });

  it('report never contains the sentinel', async () => {
    const sentinel = redactionSentinel();
    const slice = stubSlice('leaky', {
      slice: 'leaky',
      enabled: [{ name: 'has-secret-detail', status: 'fail', detail: `body contained ${sentinel}` }],
      disabled: [],
      sideEffects: {},
    });

    const report = await runFactoryPilot([slice], null, { head: HEAD, now: 0 });
    const formatted = formatPilotReport(report);

    expect(formatted).toContain(`Head: ${HEAD}`);
    expect(formatted).toContain('leaky enabled has-secret-detail fail');
    expect(formatted).not.toContain(sentinel);
  });
});

const ALL_SLICES: PilotSlice[] = [
  githubSlice,
  jiraSlice,
  rallySlice,
  linearSlice,
  channelsSlice,
  evidenceSlice,
  budgetsSlice,
  ownershipSlice,
  releaseSlice,
];

const PILOT_NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const PROJECTS = ['pilot'];
const DEFAULT_COST: DeliveryCost = { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 };

function candidate(issueId: string, complexity: TrialCandidate['complexity']): TrialCandidate {
  return { issueId, projectKey: 'pilot', complexity };
}

/** Seed-6523: 8 trivial, 6 simple, 6 medium — every block even, 20 total (D-10). */
function seed6523Candidates(): TrialCandidate[] {
  return [
    ...Array.from({ length: 8 }, (_, i) => candidate(`TRIV-${i}`, 'trivial')),
    ...Array.from({ length: 6 }, (_, i) => candidate(`SIMP-${i}`, 'simple')),
    ...Array.from({ length: 6 }, (_, i) => candidate(`MED-${i}`, 'medium')),
  ];
}

function makeAttempt(overrides: Partial<DeliveryAttempt> & { issueId: string }): DeliveryAttempt {
  return {
    projectKey: 'pilot',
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
    reviewMinutes: 45,
    reopensAfterMerge: null,
    regressions: null,
    rollbacks: null,
    cost: { ...DEFAULT_COST, cashUsd: 2 },
    ...overrides,
  };
}

describe('the full pilot run (PAN-6523 AC-1, AC-2)', () => {
  it('pilot applies the configured behavior', async () => {
    const created = createTrialManifest({ candidates: seed6523Candidates(), projects: PROJECTS, costCapUsd: 500 }, 6523);
    if (!created.ok) throw new Error('expected an ok manifest for the seed-6523 synthetic candidates');
    const manifest = created.manifest;
    expect(manifest.assignments.filter((a) => a.arm === 'factory')).toHaveLength(10);
    expect(manifest.assignments.filter((a) => a.arm === 'control')).toHaveLength(10);

    // Exactly 6 of the 20 assignments are left pending; the rest are observed, one of them
    // (a merge-day boundary) a cancelled attempt, exercising the seven-day window and failed
    // attempts (D-11).
    const observedAssignments = manifest.assignments.slice(0, 14);
    const pendingAssignments = manifest.assignments.slice(14);
    expect(pendingAssignments).toHaveLength(6);
    const mergedAt = PILOT_NOW - 10 * 86_400_000;
    const attempts: DeliveryAttempt[] = observedAssignments.map((assignment, index) =>
      index === 0
        ? makeAttempt({ issueId: assignment.issueId, outcome: 'cancelled', mergedAt: null, reviewMinutes: 20, cost: { ...DEFAULT_COST, cashUsd: 1 } })
        : makeAttempt({ issueId: assignment.issueId, mergedAt }),
    );

    const report = await runFactoryPilot(
      ALL_SLICES,
      { source: 'synthetic', manifest, attempts, observations: [] },
      { head: 'synthetic', now: PILOT_NOW },
    );

    expect(report.observed.fail).toBe(0);
    expect(report.pending).toContainEqual({ slice: 'channels', check: 'slack-machine-handler' });
    expect(report.scorecard?.decision).toBe('insufficient-data');
    expect(report.scorecard?.pending).toHaveLength(6);

    const formatted = formatPilotReport(report);
    expect(formatted).toContain('Trial data: synthetic');
    expect(formatted).toContain('No effectiveness claim: no observed trial data.');
    expect(formatted).not.toContain(redactionSentinel());

    if (process.env['FACTORY_PILOT_REPORT']) {
      const head = process.env['FACTORY_PILOT_HEAD'] ?? 'synthetic';
      const final = await runFactoryPilot(ALL_SLICES, { source: 'synthetic', manifest, attempts, observations: [] }, { head, now: PILOT_NOW });
      await writeFile(process.env['FACTORY_PILOT_REPORT'], formatPilotReport(final), 'utf8');
    }

    // The expansion rule (D-8), proved directly on a fully observed variant: at 80% of the
    // control median review effort, factory expands; at 81%, it only holds.
    function balancedScorecard(factoryReviewMinutes: number) {
      const factoryIds = Array.from({ length: 10 }, (_, i) => `FAC-${i}`);
      const controlIds = Array.from({ length: 10 }, (_, i) => `CTRL-${i}`);
      const balanced = createTrialManifest(
        {
          candidates: [...factoryIds.map((id) => candidate(id, 'trivial')), ...controlIds.map((id) => candidate(id, 'trivial'))],
          projects: PROJECTS,
          costCapUsd: 200,
        },
        1,
      );
      if (!balanced.ok) throw new Error('expected an ok balanced manifest');
      const balancedAssignments = balanced.manifest.assignments;
      const balancedAttempts = balancedAssignments.map((assignment) =>
        makeAttempt({
          issueId: assignment.issueId,
          mergedAt,
          reviewMinutes: assignment.arm === 'factory' ? factoryReviewMinutes : 100,
          cost: { ...DEFAULT_COST, cashUsd: 5 },
        }),
      );
      const controlObservations = balancedAssignments
        .filter((assignment) => assignment.arm === 'control')
        .map((assignment) => ({ issueId: assignment.issueId, reviewRecordedAt: 1, evidenceRevealedAt: 2 }));
      return scoreTrial(balanced.manifest, balancedAttempts, controlObservations, PILOT_NOW);
    }

    expect(balancedScorecard(80).decision).toBe('expand');
    expect(balancedScorecard(81).decision).toBe('hold');
  });

  it('pilot preserves state on refusal or retry', async () => {
    const report = await runFactoryPilot(ALL_SLICES, null, { head: 'synthetic', now: PILOT_NOW });

    expect(report.observed.fail).toBe(0);

    // A repeated request through a provider slice: the launch count stays exactly 1 after its
    // redelivery check, never counting the repeat as a second launch.
    const github = report.slices.find((s) => s.slice === 'github');
    expect(github?.sideEffects['launches']).toBe(1);

    // The audit trail keeps every entry across a repeat (D-3); the channels slice proves it
    // directly against a real IntegrationLedgerStore.
    const channels = report.slices.find((s) => s.slice === 'channels');
    expect(channels?.enabled.find((c) => c.name === 'release-keeps-audit')).toEqual({ name: 'release-keeps-audit', status: 'pass' });

    // The existing path without opt-in, run as a control: zero launches.
    expect(github?.disabled.find((c) => c.name === 'no-repositories-ignored')).toEqual({ name: 'no-repositories-ignored', status: 'pass' });
    const jira = report.slices.find((s) => s.slice === 'jira');
    expect(jira?.disabled.find((c) => c.name === 'not-jira-target-gone')).toEqual({ name: 'not-jira-target-gone', status: 'pass' });
  });
});
