/**
 * PAN-2908 · C-SIMPLE — the five user-facing states for simple mode.
 *
 * Simple mode answers three questions only: what is it doing, does it need me,
 * is it done. The internal machine lifecycle (PipelineState) projects onto
 * five plain-English states; simple-mode UI never renders internal phase names
 * (enforced by the copy lint — see ./strings.ts).
 *
 * Every label here must pass the banned-words lint.
 */
import type { PipelineState } from '../issuePipelineState';
import { PLAN_AND_START, PLANNED_NOT_STARTED } from '../issueStateWords';
import { simpleStepIndex } from './phases';
import type { StartProblem } from './startProblem';

export const USER_FACING_STATES = ['not-started', 'working', 'needs-you', 'ready', 'done'] as const;
export type UserFacingState = (typeof USER_FACING_STATES)[number];

/** PAN-7978: why an issue is not simply started. Only a parked one can be started from here. */
export type StartHold = 'parked' | 'vetoed' | 'epic' | { blockers: string[] };

export interface UserFacingInput {
  pipelineState: PipelineState;
  /** An agent is waiting on an AskUserQuestion / operator message. */
  pendingInput?: boolean;
  /**
   * The plan is written and the plan agent has stopped talking without asking
   * anything, and no work agent exists for the issue — so what this needs is
   * the start button. See `isPlanReadyToStart` and `hasWorkAgent` in ./derive.ts.
   */
  planReadyToStart?: boolean;
  /** An agent is past the stuck threshold, or the issue's attention is stuck. */
  stuck?: boolean;
  /** The issue has no agent, so a button that talks to one is left out. */
  noAgent?: boolean;
  /** PAN-7978: a start that is open or failed. */
  start?: { phase: 'preparing' | 'failed'; step: 'plan' | 'work'; problem?: StartProblem };
  hold?: StartHold;
  /** PAN-8025: a plan is written. Without one, a start asks how to plan. */
  planned?: boolean;
}

/** Why the task needs a human, when it does. Drives copy and home grouping. */
export type NeedsYouReason = 'question' | 'start-work' | 'problems' | 'stuck';

export interface UserFacingDisplay {
  state: UserFacingState;
  /** Short status line, e.g. "Writing code". */
  title: string;
  /** One plain sentence, e.g. "The agent is writing the code." */
  sentence: string;
  /** The ONE primary action label (plain verb phrase), or null when there is
   *  nothing useful to press (machine has it). */
  primaryAction: string | null;
  /** Secondary, quiet actions. */
  secondaryActions: string[];
  /** Set exactly when `state` is 'needs-you'; null otherwise. */
  needsYouReason: NeedsYouReason | null;
  /** The step of the track that is lit; 4 when all are done, null when none is. */
  step: number | null;
}

interface BaseDisplay {
  state: UserFacingState;
  title: string;
  sentence: string;
  primaryAction: string | null;
  needsYouReason?: NeedsYouReason;
}

const BASE_BY_PIPELINE_STATE: Record<PipelineState, BaseDisplay> = {
  planning_active:            { state: 'working', title: 'Planning', sentence: 'The agent is breaking this down into tasks.', primaryAction: null },
  // The plan exists and nothing is running: work does NOT start by itself, so
  // this is a decision, not a transition. Naming the button is the whole point.
  planning_done_awaiting_work:{ state: 'needs-you', title: PLANNED_NOT_STARTED, sentence: 'The plan is written and nothing is running. Nothing starts until you say go.', primaryAction: 'Start work', needsYouReason: 'start-work' },
  in_progress_work_running:   { state: 'working', title: 'Writing code', sentence: 'The agent is writing the code.', primaryAction: null },
  in_progress_work_idle:      { state: 'working', title: 'Paused mid-work', sentence: 'Work started but is idle right now.', primaryAction: null },
  in_review_reviewers_running:{ state: 'working', title: 'Being checked', sentence: 'The work is done and being checked over.', primaryAction: null },
  in_review_changes_requested:{ state: 'needs-you', title: 'Problems found', sentence: 'The check found problems that need fixing before this can merge.', primaryAction: 'Tell the agent to fix them', needsYouReason: 'problems' },
  in_review_approved:         { state: 'working', title: 'Almost there', sentence: 'Checks passed — finishing the last automated steps.', primaryAction: null },
  ready_to_merge:             { state: 'ready', title: 'Ready to merge', sentence: 'Done and checked — ready to merge. Nothing merges by itself.', primaryAction: 'Merge to main' },
  merged:                     { state: 'done', title: 'Merged', sentence: 'On main now. The issue is still open.', primaryAction: 'See what changed' },
  done:                       { state: 'done', title: 'Done', sentence: 'This task is complete.', primaryAction: 'See what changed' },
  canceled:                   { state: 'done', title: 'Canceled', sentence: 'This task was canceled.', primaryAction: 'See what changed' },
  generic:                    { state: 'not-started', title: 'Not started', sentence: 'No one has started this yet.', primaryAction: PLAN_AND_START },
};

/**
 * A finished plan's agent goes idle, which reads as pending input even though
 * it asked nothing. Showing the generic question card there is a lie plus an
 * answer box that goes nowhere — the true thing is "the plan is ready, press
 * start".
 */
function showsQuestion(input: UserFacingInput): boolean {
  if (!input.pendingInput) return false;
  return input.planReadyToStart !== true;
}

/**
 * The base state to project. `planning_active` is decided by the plan agent's
 * *process* being alive, which stays true while it sits idle at a prompt with
 * the plan already written — so a live-but-finished plan agent claims to still
 * be breaking the work down. The written plan is the honest signal.
 */
function baseStateFor(input: UserFacingInput): PipelineState {
  return input.planReadyToStart === true ? 'planning_done_awaiting_work' : input.pipelineState;
}

export function userFacingState(input: UserFacingInput): UserFacingState {
  return userFacingDisplay(input).state;
}

const PREPARING: Record<'plan' | 'work', string> = {
  plan: 'Overdeck is preparing the code for the agent that writes the plan. This can take a few minutes.',
  work: 'Overdeck is preparing the code for the agent that does the work. This can take a few minutes.',
};

function holdDisplay(hold: StartHold): Pick<UserFacingDisplay, 'title' | 'sentence' | 'primaryAction'> {
  if (hold === 'parked') return { title: 'Set aside', sentence: 'This was set aside on purpose, so nothing starts it by itself.', primaryAction: 'Start anyway' };
  if (hold === 'vetoed') return { title: 'Not started', sentence: 'It was decided not to build this. You can change that in Advanced.', primaryAction: null };
  if (hold === 'epic') return { title: 'Not started', sentence: 'This is a group of tasks. Start the tasks in it instead.', primaryAction: null };
  return { title: 'Not started', sentence: 'It waits until this is finished:', primaryAction: null };
}

/** Questions win, then a start that is open or failed, then a stuck agent, then why it is held back. */

export function userFacingDisplay(input: UserFacingInput): UserFacingDisplay {
  const baseState = baseStateFor(input);
  const step = simpleStepIndex(baseState);
  if (showsQuestion(input)) {
    return {
      state: 'needs-you',
      title: 'Question for you',
      sentence: 'The agent needs one decision from you before it can continue.',
      primaryAction: 'Answer',
      secondaryActions: [],
      needsYouReason: 'question',
      step: step ?? 0,
    };
  }
  if (input.start?.phase === 'preparing') {
    return { state: 'working', title: 'Getting ready', sentence: PREPARING[input.start.step], primaryAction: null, secondaryActions: [], needsYouReason: null, step: 0 };
  }
  if (input.start) {
    return {
      state: 'needs-you',
      title: 'The start failed',
      sentence: input.start.problem?.text ?? '',
      primaryAction: 'Start again',
      secondaryActions: [],
      needsYouReason: 'start-work',
      step: null,
    };
  }
  if (input.stuck) {
    return {
      state: 'needs-you',
      title: 'Stuck',
      sentence: input.noAgent ? 'The work got stuck, and no agent is there to go on with it.' : 'The agent got stuck and is not making progress.',
      primaryAction: input.noAgent ? null : 'Get it unstuck',
      secondaryActions: [],
      needsYouReason: 'stuck',
      step: step ?? 0,
    };
  }
  if (input.hold && (baseState === 'generic' || baseState === 'planning_done_awaiting_work')) {
    const held = holdDisplay(input.hold);
    // PAN-8011: a plan that is held back is still a plan. "Set aside" says more than that.
    const title = baseState === 'planning_done_awaiting_work' && input.hold !== 'parked' ? PLANNED_NOT_STARTED : held.title;
    const primaryAction = input.hold === 'parked' && baseState === 'generic' && !input.planned ? PLAN_AND_START : held.primaryAction;
    return { state: 'not-started', ...held, title, primaryAction, secondaryActions: [], needsYouReason: null, step: null };
  }
  const base = BASE_BY_PIPELINE_STATE[baseState];
  if (baseState === 'generic' && input.planned) {
    return { ...base, primaryAction: 'Start work', secondaryActions: [], needsYouReason: null, step };
  }
  if (input.noAgent && baseState === 'in_review_changes_requested') {
    return { ...base, sentence: 'The check found problems, and no agent is there to fix them.', primaryAction: null, secondaryActions: [], needsYouReason: 'problems', step };
  }
  const secondaryActions: string[] = [];
  if (baseState === 'in_progress_work_running') secondaryActions.push('Tell the agent something');
  if (base.state === 'ready') secondaryActions.push('See what changed');
  return { ...base, secondaryActions, needsYouReason: base.needsYouReason ?? null, step };
}
