/**
 * Agent status event payloads shared by every process that registers a
 * deacon-lite notifier (deacon-main.ts, main.ts). PAN-4300: one copy, so the
 * two registrations cannot drift.
 */
import type { DomainEvent } from '@overdeck/contracts';
import type { AgentState } from '../agents/agent-state-read.js';

export type AgentStatusPayload = 'starting' | 'running' | 'stopped' | 'error' | 'unknown';

export function toAgentStatusPayload(status: AgentState['status'] | undefined): AgentStatusPayload {
  return status === 'starting' || status === 'running' || status === 'stopped' || status === 'error'
    ? status
    : 'unknown';
}

export function buildAgentStatusChangedPayload(
  state: AgentState,
  previousStatus?: AgentState['status'],
  hasLiveTmuxSession?: boolean,
) {
  const payload = {
    agentId: state.id,
    issueId: state.issueId,
    status: toAgentStatusPayload(state.status),
    previousStatus: previousStatus ? toAgentStatusPayload(previousStatus) : undefined,
    stoppedByUser: state.stoppedByUser === true,
    paused: state.paused === true,
    pausedReason: state.pausedReason ?? null,
    pausedAt: state.pausedAt ?? null,
    troubled: state.troubled === true,
    troubledAt: state.troubledAt ?? null,
    consecutiveFailures: state.consecutiveFailures ?? 0,
    firstFailureInRunAt: state.firstFailureInRunAt ?? null,
    lastFailureAt: state.lastFailureAt ?? null,
    lastFailureReason: state.lastFailureReason ?? null,
    lastFailureNextRetryAt: state.lastFailureNextRetryAt ?? null,
  };
  // `hasLiveTmuxSession` is the deprecated alias of `hasLivePane` (#4105).
  return hasLiveTmuxSession === undefined ? payload : { ...payload, hasLivePane: hasLiveTmuxSession, hasLiveTmuxSession };
}

/**
 * PAN-5354: the events for an operator suspend (`POST /api/agents/:id/suspend`,
 * the Command Deck Pause button). `agent.stopped` keeps its cleanup consumers
 * (permission requests, the session index). `agent.status_changed` to `stopped`
 * records the deliberate stop that `readRecordedAgentStopAt` reads, so
 * deacon-lite never takes the suspended agent for a crashed one and resumes it.
 * The state.json itself is not changed: a suspend leaves its status as it was.
 */
export function buildSuspendedAgentEvents(
  state: AgentState,
  now: () => string = () => new Date().toISOString(),
): Array<Omit<DomainEvent, 'sequence'>> {
  return [
    { type: 'agent.stopped', timestamp: now(), payload: { agentId: state.id, issueId: state.issueId } } as Omit<DomainEvent, 'sequence'>,
    {
      type: 'agent.status_changed',
      timestamp: now(),
      payload: buildAgentStatusChangedPayload({ ...state, status: 'stopped' }, state.status, false),
    } as Omit<DomainEvent, 'sequence'>,
  ];
}

/**
 * The events for an agent deacon-lite confirmed dead. With a state.json:
 * `agent.heartbeat_dead` then `agent.status_changed` recording the transition
 * from the recorded status to `stopped` with no live pane. Without one: only
 * `agent.heartbeat_dead`. The state.json itself is not changed here;
 * `settleDeadAgentStates` (PAN-6068) settles a dead non-work agent's row later.
 */
export function buildConfirmedDeadAgentEvents(
  agentId: string,
  state: AgentState | null,
  now: () => string = () => new Date().toISOString(),
): Array<Omit<DomainEvent, 'sequence'>> {
  if (!state) {
    return [{ type: 'agent.heartbeat_dead', timestamp: now(), payload: { agentId } } as Omit<DomainEvent, 'sequence'>];
  }
  return [
    { type: 'agent.heartbeat_dead', timestamp: now(), payload: { agentId, issueId: state.issueId, sessionId: state.sessionId } } as Omit<DomainEvent, 'sequence'>,
    {
      type: 'agent.status_changed',
      timestamp: now(),
      payload: buildAgentStatusChangedPayload({ ...state, status: 'stopped' }, state.status, false),
    } as Omit<DomainEvent, 'sequence'>,
  ];
}
