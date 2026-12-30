/**
 * PAN-2908 · C-SIMPLE — the five user-facing states for simple mode.
 *
 * Simple mode answers three questions only: what is it doing, does it need me,
 * is it done. The internal machine lifecycle (PipelineState) projects onto
 * five plain-English states; simple-mode UI never renders internal phase names
 * (enforced by the copy lint — see ./strings.ts).
 *
 * PAN-8028: the word and the sentence of a state come from `issueStateWords`, so
 * simple mode says what every list says. Only the answer to a press of Start and
 * the reason why nothing starts it are written here, and they must pass the
 * banned-words lint.
 */
import type { PipelineState } from '../issuePipelineState';
import { attentionWords, PLAN_AND_START, type IssueStateWords } from '../issueStateWords';
import { simpleStepIndex } from './phases';
import type { StartProblem } from './startProblem';

export const USER_FACING_STATES = ['not-started', 'working', 'needs-you', 'ready', 'done'] as const;
export type UserFacingState = (typeof USER_FACING_STATES)[number];

/** PAN-7978: why an issue is not simply started. Only a parked one can be started from here. */
export type StartHold = 'parked' | 'vetoed' | 'epic' | { blockers: string[] };

export interface UserFacingInput {
  pipelineState: PipelineState;
  /** What the state is called, from the one table of the dashboard. */
  words: IssueStateWords;
  /** An agent is waiting on an AskUserQuestion / operator message. */
  pendingInput?: boolean;
  /**
   * The plan is written and the plan agent has stopped talking without asking
   * anything, and no work agent exists for the issue — so what this needs is
   * the start button. See `isPlanReadyToStart` and `hasWorkAgent` in ./derive.ts.
   */
  planReadyToStart?: boolean;
  /** An agent is past the stuck threshold, or the issue's attention is stuck; `api-error` names its own reason. */
  stuck?: boolean | 'api-error';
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
  /** The word of the issue, e.g. "Building", or what a press of Start gave. */
  title: string;
  /** One plain sentence. */
  sentence: string;
  /** `title` and `sentence` are about a start, not about the state of the issue. */
  start: 'preparing' | 'failed' | null;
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
  primaryAction: string | null;
  needsYouReason?: NeedsYouReason;
}

const BASE_BY_PIPELINE_STATE: Record<PipelineState, BaseDisplay> = {
  planning_active:            { state: 'working', primaryAction: null },
  // The plan exists and nothing is running: work does NOT start by itself, so
  // this is a decision, not a transition. Naming the button is the whole point.
  planning_done_awaiting_work:{ state: 'needs-you', primaryAction: 'Start work', needsYouReason: 'start-work' },
  in_progress_work_running:   { state: 'working', primaryAction: null },
  in_progress_work_idle:      { state: 'working', primaryAction: null },
  in_review_reviewers_running:{ state: 'working', primaryAction: null },
  in_review_changes_requested:{ state: 'needs-you', primaryAction: 'Tell the agent to fix them', needsYouReason: 'problems' },
  in_review_approved:         { state: 'working', primaryAction: null },
  ready_to_merge:             { state: 'ready', primaryAction: 'Merge to main' },
  merged:                     { state: 'done', primaryAction: 'See what changed' },
  done:                       { state: 'done', primaryAction: 'See what changed' },
  canceled:                   { state: 'done', primaryAction: 'See what changed' },
  generic:                    { state: 'not-started', primaryAction: PLAN_AND_START },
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

/** Why nothing starts it. The word stays the state of the issue (PAN-8028). */
function holdDisplay(hold: StartHold): Pick<UserFacingDisplay, 'sentence' | 'primaryAction'> {
  if (hold === 'parked') return { sentence: 'This was set aside on purpose, so nothing starts it by itself.', primaryAction: 'Start anyway' };
  if (hold === 'vetoed') return { sentence: 'It was decided not to build this. You can change that in Advanced.', primaryAction: null };
  if (hold === 'epic') return { sentence: 'This is a group of tasks. Start the tasks in it instead.', primaryAction: null };
  return { sentence: 'It waits until this is finished:', primaryAction: null };
}

/**
 * Questions win, then a start that is open or failed, then a stuck agent, then why it is held back.
 * The title is the word of the issue in every case but a start, which answers a press of the button.
 */
export function userFacingDisplay(input: UserFacingInput): UserFacingDisplay {
  const baseState = baseStateFor(input);
  const step = simpleStepIndex(baseState);
  const words = { title: input.words.text, sentence: input.words.sentence, start: null };
  if (showsQuestion(input)) {
    return {
      ...words,
      state: 'needs-you',
      sentence: attentionWords('needs-you').sentence,
      primaryAction: 'Answer',
      secondaryActions: [],
      needsYouReason: 'question',
      step: step ?? 0,
    };
  }
  if (input.start?.phase === 'preparing') {
    return { state: 'working', title: 'Getting ready', sentence: PREPARING[input.start.step], start: 'preparing', primaryAction: null, secondaryActions: [], needsYouReason: null, step: 0 };
  }
  if (input.start) {
    return {
      state: 'needs-you',
      title: 'The start failed',
      sentence: input.start.problem?.text ?? '',
      start: 'failed',
      primaryAction: 'Start again',
      secondaryActions: [],
      needsYouReason: 'start-work',
      step: null,
    };
  }
  if (input.stuck) {
    return {
      ...words,
      state: 'needs-you',
      sentence: input.noAgent ? 'The work got stuck, and no agent is there to go on with it.' : attentionWords(input.stuck === 'api-error' ? 'api-error' : 'stuck').sentence,
      primaryAction: input.noAgent ? null : 'Get it unstuck',
      secondaryActions: [],
      needsYouReason: 'stuck',
      step: step ?? 0,
    };
  }
  if (input.hold && (baseState === 'generic' || baseState === 'planning_done_awaiting_work')) {
    const held = holdDisplay(input.hold);
    const primaryAction = input.hold === 'parked' && baseState === 'generic' && !input.planned ? PLAN_AND_START : held.primaryAction;
    return { ...words, state: 'not-started', ...held, primaryAction, secondaryActions: [], needsYouReason: null, step: null };
  }
  const base = BASE_BY_PIPELINE_STATE[baseState];
  if (baseState === 'generic' && input.planned) {
    return { ...words, ...base, primaryAction: 'Start work', secondaryActions: [], needsYouReason: null, step };
  }
  if (input.noAgent && baseState === 'in_review_changes_requested') {
    return { ...words, ...base, sentence: 'The check found problems, and no agent is there to fix them.', primaryAction: null, secondaryActions: [], needsYouReason: 'problems', step };
  }
  const secondaryActions: string[] = [];
  if (baseState === 'in_progress_work_running') secondaryActions.push('Tell the agent something');
  if (base.state === 'ready') secondaryActions.push('See what changed');
  return { ...words, ...base, secondaryActions, needsYouReason: base.needsYouReason ?? null, step };
}
