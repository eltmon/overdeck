// PAN-8026 (WI-3): the one button at the top of an issue. This pure table names
// the candidates in order; `IssueTopBand` renders the first one that is enabled.
// `issueNextSteps` decides for every phase without a paused, stuck or stopped
// agent, a merge blocker or review findings.
// PAN-8089: the button comes only from the state of the issue. No card decides
// it; only an agent that waits for an answer changes the rows (`question`).
import type { DerivedCloseOut, DerivedIssueState } from '@overdeck/contracts';
import type { IssueActionKey, PipelinePhase } from '../../lib/issueActions';
import type { PickupStatusKey } from '../backlog/pickupStatus';
import { issueNextSteps, type NextStep } from './issueNextSteps';
import type { OperatorNeedsYou } from './types';

/** A step for one exact agent, which is not always the one that the registry's actions work on. */
export interface AgentStep {
  kind: 'continue' | 'recover' | 'conversation' | 'fixFindings';
  agentId: string;
  style: 'fill' | 'outline';
}

/** A parked issue goes on only after the operator lets it. */
export interface UnparkStep { kind: 'unpark'; style: 'fill' | 'outline' }

export type BandStep = NextStep | AgentStep | UnparkStep;

/**
 * What an agent of the issue asks: nothing, not known yet (the list of "Needs
 * you" is being read), a question whose card or answer stands beside the button,
 * or a question that only this agent's conversation shows.
 */
export type BandQuestion = 'none' | 'reading' | 'beside' | { openAgentId: string };

export interface BandStepsInput {
  question: BandQuestion;
  /** Overdeck knows where the issue stands. */
  known: boolean;
  state: DerivedIssueState['state'] | undefined;
  /** The issue is closed or cancelled. */
  closed: boolean;
  pausedAgentId: string | undefined;
  /** The first operator need other than a question, with the agent that it is about. */
  top: { kind: OperatorNeedsYou['kind']; agentId?: string } | undefined;
  phase: PipelinePhase;
  liveWorkAgentId: string | undefined;
  pickup: PickupStatusKey | null;
  closeOut: DerivedCloseOut | undefined;
  now: number;
}

const action = (key: IssueActionKey, style: 'fill' | 'outline' = 'fill'): BandStep => ({ kind: 'action', key, style });

/** The steps of the issue itself. Every other step acts on an agent, and that agent waits for the answer. */
const ISSUE_ACTIONS: ReadonlySet<IssueActionKey> = new Set(['startAgent', 'plan', 'merge', 'viewPr', 'closeOut', 'reopen']);

/** What stays beside a question, outlined: the answer is what is asked for first. */
function besideQuestion(steps: BandStep[]): BandStep[] {
  return steps.flatMap((step): BandStep[] => (step.kind === 'release' || step.kind === 'unpark' || (step.kind === 'action' && ISSUE_ACTIONS.has(step.key))
    ? [{ ...step, style: 'outline' }]
    : []));
}

export function bandSteps(input: BandStepsInput): BandStep[] {
  const steps = ladder(input);
  return input.question === 'beside' ? besideQuestion(steps) : steps;
}

/** The rows in order, first match wins. */
function ladder(input: BandStepsInput): BandStep[] {
  const { question, state, top, phase, liveWorkAgentId } = input;
  if (!input.known) return [];
  // The settings know a park before the state of the issue does.
  if (state === 'parked' || input.pickup === 'parked') return [{ kind: 'unpark', style: 'fill' }];
  if (input.closed) return [action('reopen', 'outline')];
  // Before the paused row: a card that arrives would otherwise take "Let agent continue" away.
  if (question === 'reading') return [];
  if (input.pausedAgentId) return [{ kind: 'continue', agentId: input.pausedAgentId, style: 'fill' }];
  // No card shows what it asks, for example a prompt on the screen of an agent that is not recorded yet.
  if (typeof question === 'object') return [{ kind: 'conversation', agentId: question.openAgentId, style: 'fill' }];
  if (top?.kind === 'stuck' || top?.kind === 'stopped') {
    // While a reviewer reads the change, the issue goes on without its work agent.
    const style = top.kind === 'stopped' && state === 'in-review' ? 'outline' : 'fill';
    return [top.agentId ? { kind: 'recover', agentId: top.agentId, style } : action('recoverAgent', style), action('restartAgent', style)];
  }
  if (top?.kind === 'blocker') return [action('viewPr', 'outline')];
  if (phase === 'CHANGES_REQUESTED' && liveWorkAgentId) return [{ kind: 'fixFindings', agentId: liveWorkAgentId, style: 'fill' }];
  const steps = issueNextSteps(phase, input.pickup, input.closeOut, input.now);
  return [...steps.filter(({ style }) => style === 'fill'), ...steps.filter(({ style }) => style === 'outline')];
}
