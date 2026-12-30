// PAN-8026 (WI-3): the one button at the top of an issue. This pure table names
// the candidates in order; `IssueTopBand` renders the first one that is enabled.
// `issueNextSteps` decides for every phase without a paused, stuck or stopped
// agent, a merge blocker or review findings.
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
export interface UnparkStep { kind: 'unpark'; style: 'fill' }

export type BandStep = NextStep | AgentStep | UnparkStep;

export interface BandStepsInput {
  /** A question card is open on the band, and it has its own Send. */
  cardOpen: boolean;
  /** Overdeck knows where the issue stands. */
  known: boolean;
  state: DerivedIssueState['state'] | undefined;
  /** The issue is closed or cancelled. */
  closed: boolean;
  pausedAgentId: string | undefined;
  /** The first operator need, with the agent that it is about. */
  top: { kind: OperatorNeedsYou['kind']; agentId?: string } | undefined;
  phase: PipelinePhase;
  liveWorkAgentId: string | undefined;
  pickup: PickupStatusKey | null;
  closeOut: DerivedCloseOut | undefined;
  now: number;
}

const action = (key: IssueActionKey, style: 'fill' | 'outline' = 'fill'): BandStep => ({ kind: 'action', key, style });

export function bandSteps(input: BandStepsInput): BandStep[] {
  const { state, top, phase, liveWorkAgentId } = input;
  if (input.cardOpen || !input.known) return [];
  // The settings know a park before the state of the issue does.
  if (state === 'parked' || input.pickup === 'parked') return [{ kind: 'unpark', style: 'fill' }];
  if (input.closed) return [action('reopen', 'outline')];
  if (input.pausedAgentId) return [{ kind: 'continue', agentId: input.pausedAgentId, style: 'fill' }];
  // No card shows what it asks, for example a prompt on the screen of an agent that is not recorded yet.
  if (top?.kind === 'awaiting_input' && top.agentId) return [{ kind: 'conversation', agentId: top.agentId, style: 'fill' }];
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
