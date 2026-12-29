/**
 * PAN-2908 · C-VOCAB — the ONE lifecycle vocabulary for the dashboard.
 *
 * Six phases, in order, used by every surface: Plan → Work → Review → Test →
 * Ship → Done. All legacy label sets (board columns, pipeline groups, drawer
 * timeline, cockpit stepper) must derive from this module. The conformance
 * gate (tests/unit/ux-vocabulary.test.ts) greps for the legacy sets.
 *
 * Simple mode does NOT show these words — it shows USER_FACING_STATES from
 * ./userFacingState.ts, which is a projection over the same machine state.
 */
import type { DerivedIssueState } from '@overdeck/contracts';
import type { PipelineState } from '../issuePipelineState';

export const PHASES = ['plan', 'work', 'review', 'test', 'ship', 'done'] as const;
export type Phase = (typeof PHASES)[number];

export const PHASE_LABELS: Record<Phase, string> = {
  plan: 'Plan',
  work: 'Work',
  review: 'Review',
  test: 'Test',
  ship: 'Ship',
  done: 'Done',
};

export function phaseLabel(phase: Phase): string {
  return PHASE_LABELS[phase];
}

/**
 * Visual state of one rail step. `attention` = needs a human (changes/failures).
 * `skipped` = the issue went on without it (PAN-7198); only Plan can be skipped,
 * because no recorded fact says that another phase did not happen.
 */
export type PhaseStepState = 'done' | 'current' | 'pending' | 'attention' | 'skipped';

export type PhaseRailState = Record<Phase, PhaseStepState>;

const D = 'done' as const;
const C = 'current' as const;
const P = 'pending' as const;
const A = 'attention' as const;

/**
 * Exhaustive projection from the machine's PipelineState (issuePipelineState.ts)
 * onto the six-phase rail. Every PipelineState must appear here — the unit test
 * asserts exhaustiveness so a new machine state fails to compile green without
 * choosing its user-facing meaning.
 */
const RAIL_BY_PIPELINE_STATE: Record<PipelineState, PhaseRailState> = {
  planning_active:            { plan: C, work: P, review: P, test: P, ship: P, done: P },
  planning_done_awaiting_work:{ plan: D, work: C, review: P, test: P, ship: P, done: P },
  in_progress_work_running:   { plan: D, work: C, review: P, test: P, ship: P, done: P },
  in_progress_work_idle:      { plan: D, work: C, review: P, test: P, ship: P, done: P },
  in_review_reviewers_running:{ plan: D, work: D, review: C, test: P, ship: P, done: P },
  in_review_changes_requested:{ plan: D, work: D, review: A, test: P, ship: P, done: P },
  in_review_approved:         { plan: D, work: D, review: D, test: C, ship: P, done: P },
  ready_to_merge:             { plan: D, work: D, review: D, test: D, ship: C, done: P },
  merged:                     { plan: D, work: D, review: D, test: D, ship: D, done: C },
  done:                       { plan: D, work: D, review: D, test: D, ship: D, done: D },
  canceled:                   { plan: P, work: P, review: P, test: P, ship: P, done: P },
  generic:                    { plan: P, work: P, review: P, test: P, ship: P, done: P },
};

/** PAN-7198: `plan` is the derived state's fact about a missing plan; without it, every phase behind the current one is done. */
export function phaseRailState(pipelineState: PipelineState, plan?: DerivedIssueState['plan']): PhaseRailState {
  const rail = RAIL_BY_PIPELINE_STATE[pipelineState];
  if (!plan || rail.plan !== 'done') return rail;
  if (plan !== 'planning') return { ...rail, plan: 'skipped' };
  // A planner is live and no plan exists: work has not begun unless a work agent runs.
  return { ...rail, plan: 'current', work: pipelineState === 'in_progress_work_idle' ? 'pending' : rail.work };
}

/** Why Plan is skipped, for tooltips. Says no more than Overdeck knows. */
export function planSkippedReason(plan: DerivedIssueState['plan']): string {
  return plan === 'missing' ? 'Started without a plan' : 'No plan is on record for this issue';
}

/**
 * Simple mode's four-step track (Started · Writing code · Checking · Ready)
 * projected from the same machine state. Index 4 means every step is behind us;
 * null means that no step is lit (PAN-7978).
 *
 * This is deliberately NOT derived from `currentPhase` + the six-phase rail:
 * the rail marks `work` current the moment a plan exists, which on the
 * four-step track would read as "Writing code" before any code was written.
 * A finished plan that nobody has started sits on step 0 — it started, and it
 * is waiting on you before it writes anything.
 */
const SIMPLE_STEP_BY_PIPELINE_STATE: Record<PipelineState, number | null> = {
  planning_active:             0,
  planning_done_awaiting_work: 0,
  in_progress_work_running:    1,
  in_progress_work_idle:       1,
  in_review_reviewers_running: 2,
  in_review_changes_requested: 2,
  in_review_approved:          2,
  ready_to_merge:              3,
  merged:                      4,
  done:                        4,
  canceled:                    null,
  generic:                     null,
};

export function simpleStepIndex(pipelineState: PipelineState): number | null {
  return SIMPLE_STEP_BY_PIPELINE_STATE[pipelineState];
}

/** The phase an issue is "at" (its current or attention step, else null). */
export function currentPhase(pipelineState: PipelineState): Phase | null {
  const rail = RAIL_BY_PIPELINE_STATE[pipelineState];
  for (const phase of PHASES) {
    if (rail[phase] === 'current' || rail[phase] === 'attention') return phase;
  }
  return null;
}
