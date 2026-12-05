/**
 * PAN-6033 (D-6) — active pauses: the holds Home counts and lists.
 *
 * PAN-5466: state.json keeps `paused: true` after the issue finishes, so a
 * hold on a merged or closed issue, or on an issue the dashboard no longer
 * derives a state for, is history rather than a hold. Overdeck's own
 * post-merge close-out pause is not a hold either.
 */
import { compareIssueIds, type AgentSnapshot } from '@overdeck/contracts';
import type { DerivedIssueState } from '../../types';
import { CLOSE_OUT_PAUSE_REASON } from '../../components/GodView/confluence/model';

const FINISHED_ISSUE_STATES: ReadonlySet<DerivedIssueState['state']> = new Set(['merged', 'closed']);

export function isActivePause(agent: AgentSnapshot, derivedIssueStateByIssueId: Record<string, DerivedIssueState>): boolean {
  if (agent.paused !== true || agent.pausedReason === CLOSE_OUT_PAUSE_REASON || !agent.issueId) return false;
  const issueState = derivedIssueStateByIssueId[agent.issueId.toUpperCase()]?.state;
  return issueState !== undefined && !FINISHED_ISSUE_STATES.has(issueState);
}

/** Every active pause, sorted by issue id. */
export function selectActivePauses(
  agentsById: Record<string, AgentSnapshot> | undefined,
  derivedIssueStateByIssueId: Record<string, DerivedIssueState> | undefined,
): AgentSnapshot[] {
  const derived = derivedIssueStateByIssueId ?? {};
  return Object.values(agentsById ?? {})
    .filter((agent) => isActivePause(agent, derived))
    .sort((a, b) => compareIssueIds(a.issueId ?? '', b.issueId ?? ''));
}
