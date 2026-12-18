/**
 * PAN-6523: software factory pilot harness contract. See docs/PIPELINE-GATES.md,
 * "Software factory pilot (PAN-6523)". Test-only: no product code, route, CLI verb
 * or UI. A slice drives one real factory entry point with fake boundaries and
 * returns a SliceOutcome; runFactoryPilot runs every slice and folds the checks
 * into one redacted report that never carries provider text.
 */
import type { DeliveryAttempt } from '@overdeck/contracts';

import { formatScorecard, scoreTrial, type TrialManifest, type TrialObservation, type TrialScorecard } from './factory-pilot/trial.js';

/** One observed assertion. Holds ids, counts and status words only, never provider text. */
export interface SliceCheck {
  name: string;
  status: 'pass' | 'fail' | 'pending';
  detail?: string;
}

export interface SliceOutcome {
  slice: string; // e.g. 'github'
  enabled: SliceCheck[]; // capability on
  disabled: SliceCheck[]; // features-disabled control (FR-3)
  sideEffects: Record<string, number>; // e.g. { launches: 1, ledgerWrites: 2 }
}

export interface PilotSlice {
  name: string;
  run(ctx: { now: number }): Promise<SliceOutcome>;
}

export interface PilotReport {
  head: string;
  slices: SliceOutcome[];
  observed: { pass: number; fail: number };
  pending: Array<{ slice: string; check: string }>;
  scorecard: TrialScorecard | null;
  trialSource: 'synthetic' | 'recorded' | null;
}

export interface PilotTrialInput {
  source: 'synthetic' | 'recorded';
  manifest: TrialManifest;
  attempts: readonly DeliveryAttempt[];
  observations: readonly TrialObservation[];
}

/**
 * Returns the sentinel fixtures embed in every synthetic body, comment and token,
 * so a leak into the redacted report is mechanically detectable. Built at runtime
 * (never a literal) so it cannot be mistaken for a real credential by scanners.
 */
export function redactionSentinel(): string {
  return ['PILOT', 'PRIVATE', String(6523)].join('-');
}

export async function runFactoryPilot(
  slices: readonly PilotSlice[],
  trial: PilotTrialInput | null,
  options: { head: string; now: number },
): Promise<PilotReport> {
  const outcomes: SliceOutcome[] = [];
  for (const slice of slices) {
    try {
      outcomes.push(await slice.run({ now: options.now }));
    } catch (error) {
      outcomes.push({
        slice: slice.name,
        enabled: [{ name: 'slice-threw', status: 'fail', detail: error instanceof Error ? error.constructor.name : 'UnknownError' }],
        disabled: [],
        sideEffects: {},
      });
    }
  }

  let pass = 0;
  let fail = 0;
  const pending: Array<{ slice: string; check: string }> = [];
  for (const outcome of outcomes) {
    for (const check of [...outcome.enabled, ...outcome.disabled]) {
      if (check.status === 'pass') pass += 1;
      else if (check.status === 'fail') fail += 1;
      else pending.push({ slice: outcome.slice, check: check.name });
    }
  }

  const scorecard = trial ? scoreTrial(trial.manifest, trial.attempts, trial.observations, options.now) : null;

  return {
    head: options.head,
    slices: outcomes,
    observed: { pass, fail },
    pending,
    scorecard,
    trialSource: trial ? trial.source : null,
  };
}

export function formatPilotReport(report: PilotReport): string {
  const lines: string[] = [`Head: ${report.head}`];
  for (const outcome of report.slices) {
    for (const check of outcome.enabled) {
      lines.push(`${outcome.slice} enabled ${check.name} ${check.status}`);
    }
    for (const check of outcome.disabled) {
      lines.push(`${outcome.slice} disabled ${check.name} ${check.status}`);
    }
  }
  lines.push(`Observed: ${report.observed.pass} pass, ${report.observed.fail} fail`);
  lines.push('Pending:');
  for (const item of report.pending) {
    lines.push(`${item.slice} ${item.check}`);
  }
  if (report.scorecard) {
    const scorecardText = formatScorecard(report.scorecard);
    lines.push(scorecardText);
    if (report.trialSource === 'synthetic') {
      // D-14: synthetic data never supports an effectiveness claim, whatever the decision.
      lines.push('Trial data: synthetic');
      const noClaimLine = 'No effectiveness claim: no observed trial data.';
      if (!scorecardText.endsWith(noClaimLine)) lines.push(noClaimLine);
    }
  }
  return lines.join('\n');
}
