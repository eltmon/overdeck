/**
 * Shared event reducers — pure functions for applying domain events to state (PAN-433)
 *
 * Used by:
 *   - Server read model (src/dashboard/server/read-model.ts)
 *   - Frontend Zustand store (src/dashboard/frontend/src/lib/store.ts)
 *
 * Both produce identical results for the same event, keeping server and client
 * eventually consistent (the T3Code pattern).
 */

import type { ConversationSearchActivitySnapshot } from './conversation-search-activity'
import type {
  AgentRuntimeSnapshot,
  AgentSnapshot,
  ChannelPermissionRequestSnapshot,
  DashboardSnapshot,
  EmbedProgressSnapshot,
  EnrichProgressSnapshot,
  EnrichStatsSnapshot,
  ProjectCiSnapshot,
  TicketsBeingRead,
  ResourceStats,
  RestartGateSnapshot,
  ProjectDeploySnapshot,
  ScanProgressSnapshot,
  ShutdownSnapshot,
  TurnDiffSummary,
} from './types'
import { defaultRuntimeSnapshot, mergeSnapshotRuntimeById } from './agent-runtime-merge'
import type { DerivedIssueState } from './derived-issue-state'
import type { GitHubQuotaSnapshot } from './github-quota'
import { GITHUB_PRS_READ_MODEL_LIMIT, pullRequestKeyId, type PrStateView } from './github-state'
import type { PlanUsageSnapshot } from './plan-usage'
import type { BackendPane } from './backend-pane'
import type {
  MemoryObservation,
  MemoryStatus,
  PendingTurn,
  RagDecision,
  ResetMarker,
} from './memory'
import type { DomainEvent } from './events'
import { applyIssueDelta } from './issue-delta'
import { audienceOf, type FeedRow } from './activity-feed'

// ─── Read model state shape ──────────────────────────────────────────────────

export interface ResolvedChannelPermissionDecision {
  requestId: string
  agentId: string
  issueId?: string
  behavior: 'allow' | 'deny'
}

export interface MemoryHealthSnapshot {
  projectId: string
  issueId: string
  status: 'healthy' | 'degraded' | 'failing'
  reason: string | null
  /** Human-readable cause of the most recent failure (provider error text). */
  detail?: string
  ragDecision?: RagDecision
  updatedAt: string
}

export interface MemoryRollupTriggerSnapshot {
  projectId: string
  workspaceId: string
  issueId: string
  pendingTurns: PendingTurn[]
  pendingCount: number
  threshold: number
  triggeredAt: string
}

export interface MemoryReadModelState {
  observationsByIssueId: Record<string, MemoryObservation[]>
  statusByIssueId: Record<string, MemoryStatus>
  rollupsByIssueId: Record<string, MemoryRollupTriggerSnapshot[]>
  resetMarkersByScopeId: Record<string, ResetMarker[]>
  healthByIssueId: Record<string, MemoryHealthSnapshot>
}

export interface ReadModelState {
  sequence: number
  agentsById: Record<string, AgentSnapshot>
  /**
   * PAN-800 — per-agent runtime state derived from agent.* runtime events.
   * Kept separate from agentsById because it updates on every tool call; merging
   * would cause the whole AgentSnapshot to re-diff on the frontend.
   */
  agentRuntimeById: Record<string, AgentRuntimeSnapshot>
  /** PAN-3917 FR-6 — derived pipeline state, keyed by issue id. Never persisted. */
  derivedIssueStateByIssueId: Record<string, DerivedIssueState>
  /** PAN-3917 FR-12 — live agent panes the terminal backend reports, by pane id. */
  backendPanesById: Record<string, BackendPane>
  resources: ResourceStats | null
  agentOutputById: Record<string, string[]>
  issuesRaw: unknown[]
  /** Activity rows a person may read: audience feed and timeline (PAN-6732). */
  recentActivity: unknown[]
  /** Activity rows for debugging only, apart so that telemetry never evicts news (PAN-6732). */
  diagnosticActivity: unknown[]
  /** PAN-6732 — the server's feed rows by key; `composeFeed` turns them into the view. */
  activityFeedByKey: Record<string, FeedRow>
  detailedActivity: unknown[]
  ttsActivity: unknown[]
  shadowInferenceByIssueId: Record<string, string>
  turnDiffSummariesByAgentId: Record<string, TurnDiffSummary[]>
  channelPermissionRequestsById: Record<string, ChannelPermissionRequestSnapshot>
  channelPermissionRequestIdsByAgentId: Record<string, string[]>
  resolvedChannelPermissionDecisionsById: Record<string, ResolvedChannelPermissionDecision>
  resolvedChannelPermissionDecisionIdsByAgentId: Record<string, string[]>
  dashboardLifecycle: DashboardLifecycleState
  /** Conversation names currently undergoing Overdeck-native compaction. */
  conversationsCompactingByName: Record<string, boolean>
  /** Conversation names currently waiting for user permission (PermissionRequest hook). */
  conversationsAwaitingPermissionByName: Record<string, boolean>
  /** Bumped whenever a conversation is created, so the sidebar list can refresh
   * immediately instead of waiting for its poll tick. */
  conversationsListRevision: number
  /** PAN-7177: the revision of the last `needs_you.changed`; null before one. */
  needsYouRevision: number | null
  observationsByIssueId: Record<string, MemoryObservation[]>
  statusByIssueId: Record<string, MemoryStatus>
  rollupsByIssueId: Record<string, MemoryRollupTriggerSnapshot[]>
  resetMarkersByScopeId: Record<string, ResetMarker[]>
  healthByIssueId: Record<string, MemoryHealthSnapshot>
  /** PAN-457 — active scan progress snapshot */
  scanProgress: ScanProgressSnapshot | null
  /** PAN-457 — latest enrichment stats */
  enrichStats: EnrichStatsSnapshot | null
  /** PAN-457 — latest per-session enrichment progress */
  enrichProgressBySessionId: Record<number, EnrichProgressSnapshot>
  /** PAN-457 — latest per-session embedding progress */
  embedProgressBySessionId: Record<number, EmbedProgressSnapshot>
  /** PAN-3537 — per-project default-branch CI record, keyed by project key. */
  ciByProjectKey: Record<string, ProjectCiSnapshot>
  /** PAN-7690: the lists of tickets that are not read to their end. */
  ticketsBeingRead: readonly TicketsBeingRead[]
  /** PAN-3729 — voluntary-restart approval gate; null until the gate first reports. */
  restartGate: RestartGateSnapshot | null
  /** PAN-4264 — GitHub API quota view; null until the publisher first reports. */
  githubQuota: GitHubQuotaSnapshot | null
  /** PAN-6698 — open PRs in the GitHub state store, by `<host>/<repo>#<n>`; at most 200, newest first. */
  githubPrs: Record<string, PrStateView>
  /** PAN-6054 — subscription plan usage; null until the plan-usage service first reports. */
  planUsage: PlanUsageSnapshot | null
  /** PAN-3751 — in-flight deploys keyed by project key; derived, never stored. */
  deployByProjectKey: Record<string, ProjectDeploySnapshot>
  /** PAN-5342 — the safe-shutdown drain; derived, never stored; null when none runs. */
  shutdown: ShutdownSnapshot | null
  /** PAN-5609 — conversation-search indexing; derived, never stored; null until the tracker first reports. */
  conversationSearchActivity: ConversationSearchActivitySnapshot | null
  /** sessionId (from agent snapshot or runtime claudeSessionId) → agentId index */
  agentIdBySessionId: Record<string, string>
}

export interface DashboardLifecycleState {
  active: boolean
  reason: string | null
  issueId: string | null
  trigger: string | null
  startedAt: string | null
  completedAt: string | null
  failedAt: string | null
  error: string | null
}

export const INITIAL_READ_MODEL_STATE: ReadModelState = {
  sequence: 0,
  agentsById: {},
  agentRuntimeById: {},
  derivedIssueStateByIssueId: {},
  backendPanesById: {},
  resources: null,
  agentOutputById: {},
  issuesRaw: [],
  recentActivity: [],
  diagnosticActivity: [],
  activityFeedByKey: {},
  detailedActivity: [],
  ttsActivity: [],
  shadowInferenceByIssueId: {},
  turnDiffSummariesByAgentId: {},
  channelPermissionRequestsById: {},
  channelPermissionRequestIdsByAgentId: {},
  resolvedChannelPermissionDecisionsById: {},
  resolvedChannelPermissionDecisionIdsByAgentId: {},
  conversationsCompactingByName: {},
  conversationsAwaitingPermissionByName: {},
  conversationsListRevision: 0,
  needsYouRevision: null,
  observationsByIssueId: {},
  statusByIssueId: {},
  rollupsByIssueId: {},
  resetMarkersByScopeId: {},
  healthByIssueId: {},
  scanProgress: null,
  enrichStats: null,
  enrichProgressBySessionId: {},
  embedProgressBySessionId: {},
  ciByProjectKey: {},
  ticketsBeingRead: [],
  restartGate: null,
  githubQuota: null,
  githubPrs: {},
  planUsage: null,
  deployByProjectKey: {},
  shutdown: null,
  conversationSearchActivity: null,
  agentIdBySessionId: {},
  dashboardLifecycle: {
    active: false,
    reason: null,
    issueId: null,
    trigger: null,
    startedAt: null,
    completedAt: null,
    failedAt: null,
    error: null,
  },
}

// ─── Constants ───────────────────────────────────────────────────────────────

const MAX_AGENT_OUTPUT_LINES = 200
export const MAX_ACTIVITY_ENTRIES = 50
export const MAX_DIAGNOSTIC_ENTRIES = 300
const MAX_DETAILED_ENTRIES = 200
const MAX_TTS_ENTRIES = 50
const MAX_SESSION_PROGRESS_ENTRIES = 100
export const DEFAULT_MAX_TURN_DIFF_SUMMARIES_PER_AGENT = 200
export const DEFAULT_MAX_MEMORY_OBSERVATIONS_PER_ISSUE = 50

export function getMaxMemoryObservationsPerIssue(): number {
  const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.OVERDECK_MEMORY_OBSERVATION_LIMIT
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_MEMORY_OBSERVATIONS_PER_ISSUE
}

export function trimMemoryObservations(observations: MemoryObservation[]): MemoryObservation[] {
  const max = getMaxMemoryObservationsPerIssue()
  return observations.length > max ? observations.slice(-max) : observations
}

export function getMaxTurnDiffSummariesPerAgent(): number {
  const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.OVERDECK_TURN_DIFF_SUMMARY_LIMIT
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_TURN_DIFF_SUMMARIES_PER_AGENT
}

export function isTerminalTurnDiffSummaryStatus(status: unknown): boolean {
  return status === 'stopped' || status === 'done' || status === 'archived' || status === 'closed'
}

export function trimTurnDiffSummaries(summaries: TurnDiffSummary[]): TurnDiffSummary[] {
  const max = getMaxTurnDiffSummariesPerAgent()
  return summaries.length > max ? summaries.slice(-max) : summaries
}

function upsertBoundedSessionProgress<T extends { sessionId: number; timestamp: string }>(
  bySessionId: Record<number, T>,
  progress: T,
): Record<number, T> {
  const existing = bySessionId[progress.sessionId]
  const entries = Object.values(bySessionId)
  if (existing || entries.length < MAX_SESSION_PROGRESS_ENTRIES) {
    return { ...bySessionId, [progress.sessionId]: progress }
  }
  const keep = entries
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .slice(-(MAX_SESSION_PROGRESS_ENTRIES - 1))
  const next: Record<number, T> = {}
  for (const entry of [...keep, progress]) next[entry.sessionId] = entry
  return next
}

export function omitTurnDiffSummariesForAgent(
  turnDiffSummariesByAgentId: ReadModelState['turnDiffSummariesByAgentId'] | undefined,
  agentId: string,
): ReadModelState['turnDiffSummariesByAgentId'] {
  const { [agentId]: _removed, ...rest } = turnDiffSummariesByAgentId ?? {}
  return rest
}

/** Remove all entries in agentIdBySessionId that point to the given agentId. */
function removeAgentFromSessionIndex(
  agentIdBySessionId: ReadModelState['agentIdBySessionId'] | undefined,
  agentId: string,
): ReadModelState['agentIdBySessionId'] {
  const next: Record<string, string> = {}
  for (const [sessionId, id] of Object.entries(agentIdBySessionId ?? {})) {
    if (id !== agentId) next[sessionId] = id
  }
  return next
}

// ─── syncSnapshot — bootstrap from a full DashboardSnapshot ──────────────────

export function syncSnapshot(state: ReadModelState, snapshot: DashboardSnapshot): ReadModelState {
  const agentsById: Record<string, AgentSnapshot> = {}
  for (const agent of snapshot.agents) {
    agentsById[agent.id] = agent
  }

  const derivedIssueStateByIssueId: Record<string, DerivedIssueState> = {}
  for (const derived of snapshot.derivedIssueStates ?? []) {
    derivedIssueStateByIssueId[derived.issueId] = derived
  }

  const backendPanesById: Record<string, BackendPane> = {}
  for (const pane of snapshot.backendPanes ?? []) {
    backendPanesById[pane.id] = pane
  }

  const channelPermissionRequestsById: Record<string, ChannelPermissionRequestSnapshot> = {}
  const channelPermissionRequestIdsByAgentId: Record<string, string[]> = {}
  for (const request of snapshot.channelPermissionRequests ?? []) {
    channelPermissionRequestsById[request.requestId] = request
    const existing = channelPermissionRequestIdsByAgentId[request.agentId] ?? []
    channelPermissionRequestIdsByAgentId[request.agentId] = [...existing, request.requestId]
  }

  const memory = snapshot.memory as Partial<MemoryReadModelState> | undefined

  // PAN-4522: keep a client runtime stamp that is newer than what a freshly
  // booted server served (FR-4).
  const agentRuntimeById = mergeSnapshotRuntimeById(state.agentRuntimeById, snapshot.agentRuntimeById)

  // Rebuild sessionId → agentId index from the merged runtime map (FR-5).
  const agentIdBySessionId: Record<string, string> = {}
  for (const agent of snapshot.agents) {
    if (agent.sessionId) agentIdBySessionId[agent.sessionId] = agent.id
  }
  for (const [agentId, runtime] of Object.entries(agentRuntimeById)) {
    if (runtime.claudeSessionId) agentIdBySessionId[runtime.claudeSessionId] = agentId
  }

  return {
    ...state,
    sequence: snapshot.sequence,
    agentsById,
    derivedIssueStateByIssueId,
    backendPanesById,
    agentRuntimeById,
    channelPermissionRequestsById,
    channelPermissionRequestIdsByAgentId,
    resolvedChannelPermissionDecisionsById: {},
    resolvedChannelPermissionDecisionIdsByAgentId: {},
    resources: (snapshot.resources as ResourceStats | undefined) ?? null,
    issuesRaw: (snapshot as any).issues ?? state.issuesRaw,
    recentActivity: snapshot.recentActivity ? [...snapshot.recentActivity] : state.recentActivity,
    observationsByIssueId: memory?.observationsByIssueId ?? state.observationsByIssueId,
    statusByIssueId: memory?.statusByIssueId ?? state.statusByIssueId,
    rollupsByIssueId: memory?.rollupsByIssueId ?? state.rollupsByIssueId,
    resetMarkersByScopeId: memory?.resetMarkersByScopeId ?? state.resetMarkersByScopeId,
    healthByIssueId: memory?.healthByIssueId ?? state.healthByIssueId,
    scanProgress: snapshot.scanProgress ?? null,
    enrichStats: snapshot.enrichStats ?? null,
    enrichProgressBySessionId: snapshot.enrichProgressBySessionId ?? {},
    embedProgressBySessionId: snapshot.embedProgressBySessionId ?? {},
    ciByProjectKey: snapshot.ciByProjectKey ?? state.ciByProjectKey,
    ticketsBeingRead: snapshot.ticketsBeingRead ?? [],
    restartGate: snapshot.restartGate ?? state.restartGate,
    githubQuota: snapshot.githubQuota ?? state.githubQuota,
    githubPrs: snapshot.githubPrs ?? {},
    planUsage: snapshot.planUsage ?? state.planUsage,
    deployByProjectKey: snapshot.deployByProjectKey ?? state.deployByProjectKey,
    // PAN-5342: never fall back to the old state; a fresh boot has no drain.
    shutdown: snapshot.shutdown ?? null,
    conversationSearchActivity: snapshot.conversationSearchActivity ?? null,
    agentIdBySessionId,
  }
}

/**
 * #4105 — `hasLivePane` and its deprecated alias `hasLiveTmuxSession` carry one
 * fact. An agent snapshot from a stored event may carry only the old name; fill
 * whichever one is missing so readers of either name agree.
 */
export function withPaneLivenessAlias(agent: AgentSnapshot): AgentSnapshot {
  const pane = agent.hasLivePane ?? agent.hasLiveTmuxSession
  if (pane === undefined || (agent.hasLivePane === pane && agent.hasLiveTmuxSession === pane)) return agent
  return { ...agent, hasLivePane: pane, hasLiveTmuxSession: pane }
}

const observedCi = (record: ProjectCiSnapshot | undefined): ProjectCiSnapshot | undefined => (record?.lastKnown ? undefined : record)

// ─── applyEvent — apply a single domain event ───────────────────────────────

/** Hooks that report `idle` although no turn ended: the session starts, or was compacted, maybe in the middle of a turn (PAN-7710). */
const NOT_A_TURN_END: ReadonlySet<string> = new Set(['SessionStart', 'PostCompact'])

/** Leaves the key out: an explicit `undefined` is not a valid JSON value in a snapshot. */
function withoutTurnEnd(snapshot: AgentRuntimeSnapshot): AgentRuntimeSnapshot {
  const { turnEndedAt: _ended, ...rest } = snapshot
  return rest
}

export function applyEvent(state: ReadModelState, event: DomainEvent): ReadModelState {
  switch (event.type) {
    case 'agent.created': {
      const existing = state.agentsById[event.payload.agentId]
      const agent = withPaneLivenessAlias(event.payload.agent)
      const nextAgentIdBySessionId = agent.sessionId
        ? { ...state.agentIdBySessionId, [agent.sessionId]: agent.id }
        : state.agentIdBySessionId
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: {
          ...state.agentsById,
          [event.payload.agentId]: existing
            ? { ...existing, ...agent }
            : agent,
        },
        agentIdBySessionId: nextAgentIdBySessionId,
      }
    }

    case 'agent.started': {
      const agent = withPaneLivenessAlias(event.payload.agent)
      const nextAgentIdBySessionId = agent.sessionId
        ? { ...state.agentIdBySessionId, [agent.sessionId]: agent.id }
        : state.agentIdBySessionId
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: {
          ...state.agentsById,
          [event.payload.agentId]: agent,
        },
        agentIdBySessionId: nextAgentIdBySessionId,
      }
    }

    case 'agent.enrichment_changed': {
      const agent = state.agentsById[event.payload.agentId]
      if (!agent) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: {
          ...state.agentsById,
          [event.payload.agentId]: {
            ...agent,
            role: event.payload.role ?? agent.role,
            hasPendingQuestion: event.payload.hasPendingQuestion ?? false,
            pendingQuestionCount: event.payload.pendingQuestionCount ?? 0,
            pendingQuestionPrompt: event.payload.pendingQuestionPrompt,
            pendingQuestionReason: event.payload.pendingQuestionReason,
            approvalWaitingSince: event.payload.approvalWaitingSince,
            pendingInputCount: event.payload.pendingInputCount,
            pendingInputKinds: event.payload.pendingInputKinds,
            pendingAskUserQuestion: event.payload.pendingAskUserQuestion,
            pendingProposedPlan: event.payload.pendingProposedPlan,
            resolution: event.payload.resolution,
            resolutionCount: event.payload.resolutionCount,
            turnEndAssessment: event.payload.turnEndAssessment,
            deftExternalEscalations: event.payload.deftExternalEscalations,
          },
        },
      }
    }

    case 'agent.live_figures_changed': {
      const agent = state.agentsById[event.payload.agentId]
      if (!agent) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      const nextAgent = { ...agent }
      if ('costSoFar' in event.payload) {
        if (event.payload.costSoFar === null || event.payload.costSoFar === undefined) {
          delete nextAgent.costSoFar
        } else {
          nextAgent.costSoFar = event.payload.costSoFar
        }
      }
      if ('lastActivity' in event.payload) {
        const incomingActivity = event.payload.lastActivity
        if (incomingActivity === null || incomingActivity === undefined) {
          delete nextAgent.lastActivity
        } else {
          // A delayed emission (the publisher's read raced a later
          // agent.stopped) must not move a newer stored lastActivity
          // backward — only accept it with no stored value, or one that
          // doesn't parse, or one it doesn't precede.
          const storedAt = nextAgent.lastActivity ? Date.parse(nextAgent.lastActivity) : NaN
          const incomingAt = Date.parse(incomingActivity)
          if (!Number.isFinite(storedAt) || !Number.isFinite(incomingAt) || incomingAt >= storedAt) {
            nextAgent.lastActivity = incomingActivity
          }
        }
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: {
          ...state.agentsById,
          [event.payload.agentId]: nextAgent,
        },
      }
    }

    case 'agent.stopped': {
      const stoppedAgent = state.agentsById[event.payload.agentId]
      const nextAgentsById = stoppedAgent
        ? {
            ...state.agentsById,
            [event.payload.agentId]: {
              ...stoppedAgent,
              status: 'stopped' as const,
              hasLivePane: false,
              hasLiveTmuxSession: false,
              lastActivity: event.timestamp,
            },
          }
        : state.agentsById
      // PAN-800 — mark the runtime snapshot stopped too. pan kill bypasses the
      // Stop hook, so without this fold a killed agent shows activity: "idle"
      // forever. Retain the row (don't delete) so the projection cache has the
      // last-known snapshot for forensics.
      const runtimeById = state.agentRuntimeById ?? {}
      const prevRuntime = runtimeById[event.payload.agentId]
      const nextRuntimeById = prevRuntime
        ? {
            ...runtimeById,
            [event.payload.agentId]: {
              ...prevRuntime,
              activity: 'stopped' as const,
              currentTool: undefined,
              toolStartedAt: undefined,
              currentToolDescription: undefined,
              thinking: undefined,
              waiting: undefined,
              channelReply: undefined,
              lastActivity: event.timestamp,
              updatedAtSequence: event.sequence,
            },
          }
        : runtimeById
      const permissionRequestIdsByAgentId = state.channelPermissionRequestIdsByAgentId ?? {}
      const pendingIds = permissionRequestIdsByAgentId[event.payload.agentId] ?? []
      const nextPermissionRequestsById = { ...state.channelPermissionRequestsById }
      for (const requestId of pendingIds) {
        delete nextPermissionRequestsById[requestId]
      }
      const { [event.payload.agentId]: _removedPendingIds, ...restPendingIds } =
        permissionRequestIdsByAgentId

      const resolvedDecisionIdsByAgentId = state.resolvedChannelPermissionDecisionIdsByAgentId ?? {}
      const resolvedIds = resolvedDecisionIdsByAgentId[event.payload.agentId] ?? []
      const nextResolvedDecisionsById = { ...(state.resolvedChannelPermissionDecisionsById ?? {}) }
      for (const requestId of resolvedIds) {
        delete nextResolvedDecisionsById[requestId]
      }
      const { [event.payload.agentId]: _removedResolvedIds, ...restResolvedIds } =
        resolvedDecisionIdsByAgentId

      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: nextAgentsById,
        agentRuntimeById: nextRuntimeById,
        channelPermissionRequestsById: nextPermissionRequestsById,
        channelPermissionRequestIdsByAgentId: restPendingIds,
        resolvedChannelPermissionDecisionsById: nextResolvedDecisionsById,
        resolvedChannelPermissionDecisionIdsByAgentId: restResolvedIds,
        turnDiffSummariesByAgentId: omitTurnDiffSummariesForAgent(state.turnDiffSummariesByAgentId, event.payload.agentId),
        agentIdBySessionId: removeAgentFromSessionIndex(state.agentIdBySessionId, event.payload.agentId),
      }
    }

    case 'agent.status_changed': {
      const agent = state.agentsById[event.payload.agentId] ?? (
        event.payload.role === 'strike' && event.payload.issueId
          ? {
              id: event.payload.agentId,
              issueId: event.payload.issueId,
              status: event.payload.status,
              role: 'strike' as const,
              startedAt: event.timestamp,
            }
          : undefined
      )
      if (!agent) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      const nextTurnDiffSummariesByAgentId = isTerminalTurnDiffSummaryStatus(event.payload.status)
        ? omitTurnDiffSummariesForAgent(state.turnDiffSummariesByAgentId, event.payload.agentId)
        : state.turnDiffSummariesByAgentId
      const nextAgent: AgentSnapshot = (() => {
        const base: Record<string, unknown> = { ...agent, status: event.payload.status }
        const optionalFields = [
          'hasLivePane', 'hasLiveTmuxSession', 'stoppedByUser', 'stoppedByPause', 'paused', 'pausedReason', 'pausedAt',
          'troubled', 'troubledAt', 'consecutiveFailures',
          'firstFailureInRunAt', 'lastFailureAt', 'lastFailureReason', 'lastFailureNextRetryAt',
          'kickoffDelivered', 'hostOverride', 'role', 'model', 'workspace', 'sessionId',
          'lastActivity', 'lastResumeAt', 'stoppedAt', 'branch', 'costSoFar',
          'phase', 'workType', 'roleRunHead',
          'flywheelRunId', 'reviewSubRole', 'reviewRunId', 'reviewOutputPath',
          'reviewSynthesisAgentId', 'reviewDeadlineAt', 'reviewMonitorSignaled', 'reviewRetryAttempt',
          'inspectSubRole', 'deliveryMethod', 'supervisorEnabled', 'channelsEnabled',
        ] as const
        for (const field of optionalFields) {
          if (field in event.payload) {
            const value = (event.payload as Record<string, unknown>)[field]
            if (value === null || value === undefined) {
              delete base[field]
            } else {
              base[field] = value
            }
          }
        }
        // #4105 — `hasLivePane` and its deprecated alias `hasLiveTmuxSession`
        // carry one fact. A producer (or a stored event) may send either name;
        // the snapshot always carries both, so readers of either agree.
        const payloadPane = event.payload.hasLivePane ?? event.payload.hasLiveTmuxSession
        if ('hasLivePane' in event.payload || 'hasLiveTmuxSession' in event.payload) {
          if (payloadPane === null || payloadPane === undefined) {
            delete base['hasLivePane']
            delete base['hasLiveTmuxSession']
          } else {
            base['hasLivePane'] = payloadPane
            base['hasLiveTmuxSession'] = payloadPane
          }
        }
        // PAN-1520 (fixes #339) — clear stale pending-input fields whenever the
        // agent transitions out of an actively-running state. The enrichment
        // poller stops emitting events for non-running agents, so without this
        // a paused or stopped agent would keep showing INPUT/AskUserQuestion
        // forever from the operator's perspective.
        // PAN-2633 — an idle-alive agent (stopped-shaped status, live tmux pane)
        // is the archetypal awaiting-operator state and must keep its pending-input
        // payload; gate the wipe on the liveness flag carried in the event.
        const sessionAlive = payloadPane === true
        if (event.payload.status !== 'running' && event.payload.status !== 'starting' && !sessionAlive) {
          delete base['hasPendingQuestion']
          delete base['pendingQuestionCount']
          delete base['pendingQuestionPrompt']
          delete base['pendingQuestionReason']
          delete base['approvalWaitingSince']
          delete base['pendingInputCount']
          delete base['pendingInputKinds']
          delete base['pendingAskUserQuestion']
          delete base['pendingProposedPlan']
          delete base['turnEndAssessment']
          delete base['deftExternalEscalations']
        }
        return base as AgentSnapshot
      })()

      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: {
          ...state.agentsById,
          [event.payload.agentId]: nextAgent,
        },
        turnDiffSummariesByAgentId: nextTurnDiffSummariesByAgentId,
        agentIdBySessionId: event.payload.sessionId
          ? { ...state.agentIdBySessionId, [event.payload.sessionId]: event.payload.agentId }
          : state.agentIdBySessionId,
      }
    }

    case 'agent.heartbeat_dead': {
      const agent = state.agentsById[event.payload.agentId]
      if (!agent) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      const runtimeById = state.agentRuntimeById ?? {}
      const prevRuntime = runtimeById[event.payload.agentId]
      const nextRuntimeById = prevRuntime
        ? {
            ...runtimeById,
            [event.payload.agentId]: {
              ...prevRuntime,
              activity: 'stopped' as const,
              currentTool: undefined,
              toolStartedAt: undefined,
              currentToolDescription: undefined,
              thinking: undefined,
              waiting: undefined,
              channelReply: undefined,
              lastActivity: event.timestamp,
              updatedAtSequence: event.sequence,
            },
          }
        : runtimeById
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: {
          ...state.agentsById,
          [event.payload.agentId]: { ...agent, status: 'error' as const },
        },
        agentRuntimeById: nextRuntimeById,
      }
    }

    case 'agent.output_received': {
      const existing = state.agentOutputById[event.payload.agentId] ?? []
      const updated = [...existing, ...event.payload.lines].slice(-MAX_AGENT_OUTPUT_LINES)
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentOutputById: {
          ...state.agentOutputById,
          [event.payload.agentId]: updated,
        },
      }
    }

    // PAN-3917 FR-6 — the derived pipeline state of one issue. The server
    // recomputes it from the tracker, the forge, git and the terminal backend
    // and fans it out with `emitOnly`; nothing is stored.
    case 'issue_state.changed':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        derivedIssueStateByIssueId: {
          ...state.derivedIssueStateByIssueId,
          [event.payload.issueState.issueId]: event.payload.issueState,
        },
      }

    // PAN-3917 FR-12 — live pane inventory. Also `emitOnly`.
    case 'backend_pane.changed':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        backendPanesById: {
          ...state.backendPanesById,
          [event.payload.pane.id]: event.payload.pane,
        },
      }

    case 'backend_pane.removed': {
      const { [event.payload.paneId]: _removed, ...rest } = state.backendPanesById
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        backendPanesById: rest,
      }
    }

    // Review lifecycle telemetry. The reviewer roster and its verdict are read
    // from the backend pane inventory and the PR, so these are sequence-only.
    case 'review.reviewer_started':
    case 'review.reviewer_completed':
    case 'review.specialist.timed_out':
    case 'review.coordinator_started':
    case 'review.coordinator.died':
    case 'pipeline.review-started':
    case 'pipeline.review-completed':
    case 'pipeline.test-started':
    case 'pipeline.test-completed':
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }

    case 'merge.ready':
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }

    // PAN-1048 — specialist.* events still flow but no longer feed a separate
    // projection. The same lifecycle is now visible via agent.started /
    // agent.stopped + role-filtered agentsById. Sequence-only update keeps
    // clients in lockstep.
    case 'specialist.started':
    case 'specialist.completed':
    case 'specialist.failed':
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }

    case 'project.ci_suite_observed': {
      const p = event.payload
      // What was known before the start gives way to anything that GitHub says now.
      const existing = observedCi(state.ciByProjectKey[p.projectKey])
      const suite = {
        status: p.status,
        conclusion: p.conclusion,
        htmlUrl: p.htmlUrl,
        observedAt: p.observedAt,
      }

      let next: ProjectCiSnapshot
      if (!existing) {
        if (p.authoritativeHead !== true) {
          return { ...state, sequence: Math.max(state.sequence, event.sequence) }
        }
        next = {
          projectKey: p.projectKey, repo: p.repo, branch: p.branch, headSha: p.headSha,
          suites: { [p.suiteId]: suite }, updatedAt: p.observedAt,
        }
      } else if (existing.headSha === p.headSha) {
        const existingSuite = existing.suites[p.suiteId]
        const existingSuiteObservedAt = existingSuite?.observedAt ?? existing.updatedAt
        if (existingSuite && p.observedAt < existingSuiteObservedAt) {
          return { ...state, sequence: Math.max(state.sequence, event.sequence) }
        }
        next = {
          ...existing,
          suites: { ...existing.suites, [p.suiteId]: suite },
          updatedAt: p.observedAt > existing.updatedAt ? p.observedAt : existing.updatedAt,
        }
      } else if (p.authoritativeHead === true && p.observedAt >= existing.updatedAt) {
        next = {
          projectKey: p.projectKey, repo: p.repo, branch: p.branch, headSha: p.headSha,
          suites: { [p.suiteId]: suite }, updatedAt: p.observedAt,
        }
      } else {
        return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      }

      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        ciByProjectKey: { ...state.ciByProjectKey, [p.projectKey]: next },
      }
    }

    case 'project.ci_head_observed': {
      const p = event.payload
      const existing = observedCi(state.ciByProjectKey[p.projectKey])
      if (p.lastKnown && state.ciByProjectKey[p.projectKey]) {
        return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      }
      if (existing && p.observedAt < existing.updatedAt) {
        return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      }

      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        ciByProjectKey: {
          ...state.ciByProjectKey,
          [p.projectKey]: {
            projectKey: p.projectKey,
            repo: p.repo,
            branch: p.branch,
            headSha: p.headSha,
            suites: p.suites,
            updatedAt: p.observedAt,
            ...(p.lastKnown ? { lastKnown: true } : {}),
          },
        },
      }
    }

    // PAN-3729: the payload is the complete gate projection, so this is a
    // plain replace — no merge, no ordering guard. The gate has exactly one
    // writer, and it emits after every state transition.
    case 'restart_gate.changed':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        restartGate: {
          status: event.payload.status,
          pending: event.payload.pending,
          // PAN-3731: carries the "requesters went away without restarting"
          // notice. Dropping it here would silently starve the banner.
          ...(event.payload.lastOutcome === undefined ? {} : { lastOutcome: event.payload.lastOutcome }),
          // PAN-5007: the operator restart hold. A payload without it clears
          // the hold, so a release reaches the banner on the next publish.
          ...(event.payload.restartHold === undefined ? {} : { restartHold: event.payload.restartHold }),
        },
      }

    // PAN-4264: the complete quota snapshot, plain replace — like the restart gate.
    case 'github_quota.changed':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        githubQuota: event.payload,
      }

    // PAN-7177: a signal to read the needs-you feeds again.
    case 'needs_you.changed':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        needsYouRevision: event.payload.revision,
      }

    // PAN-6698: one PR's complete view; a finished PR leaves the record.
    case 'github.pr_state_changed': {
      const id = pullRequestKeyId(event.payload.key)
      const { [id]: _previous, ...others } = state.githubPrs
      const entries: Array<[string, PrStateView]> = Object.entries(others)
      if (event.payload.snapshot.state === 'open') entries.push([id, event.payload])
      if (entries.length > GITHUB_PRS_READ_MODEL_LIMIT) {
        entries.sort(([, a], [, b]) => (a.observedAt < b.observedAt ? 1 : a.observedAt > b.observedAt ? -1 : 0))
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        githubPrs: Object.fromEntries(entries.slice(0, GITHUB_PRS_READ_MODEL_LIMIT)),
      }
    }

    // PAN-6698: for live subscribers; `ciByProjectKey` stays the read model's CI record.
    case 'github.ci_state_changed':
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }

    // PAN-6054: the complete plan-usage snapshot, plain replace — like the GitHub quota.
    case 'plan_usage.changed':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        planUsage: event.payload,
      }

    // PAN-3751: complete projection, plain replace — like the restart gate.
    case 'project.deploy_changed':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        deployByProjectKey: event.payload.deploys,
      }

    case 'system.shutdown_changed':
      return { ...state, sequence: Math.max(state.sequence, event.sequence), shutdown: event.payload.shutdown }

    // PAN-5609: complete activity snapshot, plain replace — like the shutdown drain.
    case 'conversation_search.activity_changed':
      return { ...state, sequence: Math.max(state.sequence, event.sequence), conversationSearchActivity: event.payload.activity }

    case 'resources.updated':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        resources: event.payload.resources,
      }

    case 'issues.snapshot':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        issuesRaw: event.payload.issues as unknown[],
      }

    case 'issues.read_progress':
      return { ...state, sequence: Math.max(state.sequence, event.sequence), ticketsBeingRead: event.payload.reading }

    case 'issues.updated':
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }

    case 'issues.delta':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        issuesRaw: applyIssueDelta(state.issuesRaw, event.payload),
      }

    case 'issue.statusChanged': {
      const { issueId, status, canonicalStatus, labels, ticketStatusKept } = event.payload
      if (ticketStatusKept) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      const updatedIssues = (state.issuesRaw as Array<Record<string, unknown>>).map(issue =>
        issue['identifier'] === issueId || issue['id'] === issueId
          ? { ...issue, status, canonicalStatus, state: canonicalStatus, ...(labels ? { labels } : {}) }
          : issue
      )
      return { ...state, sequence: Math.max(state.sequence, event.sequence), issuesRaw: updatedIssues }
    }

    case 'activity.updated':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        recentActivity: (event.payload.events as unknown[]).slice(0, MAX_ACTIVITY_ENTRIES),
      }

    case 'shadow.inference_update':
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        shadowInferenceByIssueId: {
          ...state.shadowInferenceByIssueId,
          [event.payload.issueId]: event.payload.content,
        },
      }

    case 'planning.started': {
      const sessionName = event.payload.sessionName as string
      const issueId = event.payload.issueId as string
      if (sessionName) {
        return {
          ...state,
          sequence: Math.max(state.sequence, event.sequence),
          agentsById: {
            ...state.agentsById,
            [sessionName]: {
              ...state.agentsById[sessionName],
              id: sessionName,
              issueId,
              status: 'running',
              startedAt: event.timestamp,
              runtime: (event.payload.harness as 'claude-code' | 'pi' | 'codex') ?? 'claude-code',
              role: 'plan' as const,
            },
          },
        }
      }
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }
    }
    case 'workspace.created':
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }

    case 'workspace.wipe_started': {
      const { issueId } = event.payload
      const updatedIssues = (state.issuesRaw as Array<Record<string, unknown>>).map(issue => {
        if (issue['identifier'] === issueId || issue['id'] === issueId) {
          return { ...issue, canonicalStatus: 'wiping', state: 'wiping' }
        }
        return issue
      })
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        issuesRaw: updatedIssues,
      }
    }

    case 'workspace.destroyed':
    case 'workspace.deleted': {
      const { issueId } = event.payload
      const removedAgentIds = Object.entries(state.agentsById)
        .filter(([, agent]) => agent.issueId === issueId)
        .map(([agentId]) => agentId)
      const updatedAgents = Object.fromEntries(
        Object.entries(state.agentsById).filter(([, agent]) => agent.issueId !== issueId)
      )
      let nextTurnDiffSummariesByAgentId = state.turnDiffSummariesByAgentId
      let nextAgentIdBySessionId = state.agentIdBySessionId
      for (const agentId of removedAgentIds) {
        nextTurnDiffSummariesByAgentId = omitTurnDiffSummariesForAgent(nextTurnDiffSummariesByAgentId, agentId)
        nextAgentIdBySessionId = removeAgentFromSessionIndex(nextAgentIdBySessionId, agentId)
      }
      const updatedIssues = (state.issuesRaw as Array<Record<string, unknown>>).map(issue => {
        if (issue['identifier'] === issueId || issue['id'] === issueId) {
          return { ...issue, status: 'Todo', canonicalStatus: 'todo', state: 'todo' }
        }
        return issue
      })
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: updatedAgents,
        turnDiffSummariesByAgentId: nextTurnDiffSummariesByAgentId,
        agentIdBySessionId: nextAgentIdBySessionId,
        issuesRaw: updatedIssues,
      }
    }

    case 'workspace.aborted': {
      const { issueId, sessionName } = event.payload
      let updatedAgents: typeof state.agentsById
      let nextTurnDiffSummariesByAgentId = state.turnDiffSummariesByAgentId
      let nextAgentIdBySessionId = state.agentIdBySessionId
      if (sessionName) {
        const { [sessionName]: _removed, ...rest } = state.agentsById
        updatedAgents = rest
        nextTurnDiffSummariesByAgentId = omitTurnDiffSummariesForAgent(nextTurnDiffSummariesByAgentId, sessionName)
        nextAgentIdBySessionId = removeAgentFromSessionIndex(nextAgentIdBySessionId, sessionName)
      } else {
        const removedAgentIds = Object.entries(state.agentsById)
          .filter(([, agent]) => agent.issueId === issueId)
          .map(([agentId]) => agentId)
        updatedAgents = Object.fromEntries(
          Object.entries(state.agentsById).filter(([, agent]) => agent.issueId !== issueId)
        )
        for (const agentId of removedAgentIds) {
          nextTurnDiffSummariesByAgentId = omitTurnDiffSummariesForAgent(nextTurnDiffSummariesByAgentId, agentId)
          nextAgentIdBySessionId = removeAgentFromSessionIndex(nextAgentIdBySessionId, agentId)
        }
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentsById: updatedAgents,
        turnDiffSummariesByAgentId: nextTurnDiffSummariesByAgentId,
        agentIdBySessionId: nextAgentIdBySessionId,
      }
    }

    case 'planning.failed':
    case 'planning.sync':
    case 'plan.item_status_changed':
    case 'plan.subitem_status_changed':
    case 'plan.items_unblocked':
    case 'operator.intervention':
    case 'substrate.bug_filed':
    case 'cost.event_recorded':
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }

    case 'memory.observation_created': {
      const observation = event.payload.observation
      // A null issueId (main/scratch workspace turn, PRD D-6) falls back to
      // workspaceId as the read-model key until events-workspaceid widens this.
      const observationKey = observation.issueId ?? observation.workspaceId
      const existing = state.observationsByIssueId[observationKey] ?? []
      const index = existing.findIndex(entry => entry.id === observation.id)
      const updated = trimMemoryObservations(index === -1
        ? [...existing, observation]
        : existing.map((entry, entryIndex) => entryIndex === index ? observation : entry))
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        observationsByIssueId: {
          ...state.observationsByIssueId,
          [observationKey]: updated,
        },
      }
    }

    case 'memory.status_updated': {
      const { identity, status } = event.payload
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        statusByIssueId: {
          ...state.statusByIssueId,
          [identity.issueId]: status,
        },
      }
    }

    case 'memory.rollup_triggered': {
      const trigger: MemoryRollupTriggerSnapshot = {
        projectId: event.payload.projectId,
        workspaceId: event.payload.workspaceId,
        issueId: event.payload.issueId,
        pendingTurns: [],
        pendingCount: event.payload.pendingCount,
        threshold: event.payload.threshold,
        triggeredAt: event.timestamp,
      }
      const existing = state.rollupsByIssueId[event.payload.issueId] ?? []
      const updated = [...existing, trigger].slice(-10)
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        rollupsByIssueId: {
          ...state.rollupsByIssueId,
          [event.payload.issueId]: updated,
        },
      }
    }

    case 'memory.reset_marker_created': {
      const { marker } = event.payload
      const key = `${marker.scope}:${marker.scopeId}`
      const existing = state.resetMarkersByScopeId[key] ?? []
      const index = existing.findIndex(entry => entry.id === marker.id)
      const updated = index === -1
        ? [...existing, marker]
        : existing.map((entry, entryIndex) => entryIndex === index ? marker : entry)
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        resetMarkersByScopeId: {
          ...state.resetMarkersByScopeId,
          [key]: updated,
        },
      }
    }

    case 'memory.health_changed': {
      const health: MemoryHealthSnapshot = {
        projectId: event.payload.projectId,
        issueId: event.payload.issueId,
        status: event.payload.status,
        reason: event.payload.reason,
        // Omit absent optionals entirely — an explicit `key: undefined` is not a
        // valid JSON value and makes the whole DashboardSnapshot fail the
        // Schema.Json codec used for the `memory` field, breaking the RPC bootstrap.
        ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
        ...(event.payload.ragDecision !== undefined ? { ragDecision: event.payload.ragDecision } : {}),
        updatedAt: event.timestamp,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        healthByIssueId: {
          ...state.healthByIssueId,
          [event.payload.issueId]: health,
        },
      }
    }

    // ─── PAN-800 Agent Runtime Events ──────────────────────────────────────
    case 'agent.hook_fired':
      return { ...state, sequence: Math.max(state.sequence, event.sequence) }

    case 'agent.activity_changed': {
      const { agentId, activity, currentTool, toolDescription, hookName } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const turn = activity === 'idle' && !NOT_A_TURN_END.has(hookName ?? '') ? { ...prev, turnEndedAt: event.timestamp }
        : activity === 'working' && hookName !== 'PreCompact' ? withoutTurnEnd(prev)
        : prev
      const next: AgentRuntimeSnapshot = {
        ...turn,
        activity,
        currentTool: activity === 'working' ? currentTool : undefined,
        currentToolDescription: activity === 'working' ? toolDescription : undefined,
        // PAN-5342: the age of the tool in flight, for the shutdown banner.
        toolStartedAt: activity !== 'working' ? undefined
          : hookName === 'PreToolUse' ? event.timestamp
          : hookName === 'PostToolUse' ? undefined
          : prev.toolStartedAt,
        // Clear thinking/waiting on transitions away from those activities.
        thinking: activity === 'thinking' ? prev.thinking : undefined,
        waiting: activity === 'waiting' ? prev.waiting : undefined,
        channelReply: activity === 'working' ? undefined : prev.channelReply,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.thinking_started': {
      const { agentId, lastToolAt } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const next: AgentRuntimeSnapshot = {
        ...withoutTurnEnd(prev),
        activity: 'thinking',
        currentTool: undefined,
        toolStartedAt: undefined,
        currentToolDescription: undefined,
        thinking: { since: event.timestamp, lastToolAt },
        waiting: undefined,
        channelReply: undefined,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.thinking_stopped': {
      const { agentId } = event.payload
      const prev = state.agentRuntimeById[agentId]
      if (!prev) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      // Clear the thinking state but leave activity for the follow-up event
      // (agent.activity_changed / waiting_started / stopped) to set.
      const next: AgentRuntimeSnapshot = {
        ...prev,
        thinking: undefined,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.waiting_started': {
      const { agentId, reason, message } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const next: AgentRuntimeSnapshot = {
        ...prev,
        activity: 'waiting',
        currentTool: undefined,
        toolStartedAt: undefined,
        currentToolDescription: undefined,
        thinking: undefined,
        waiting: {
          reason,
          startedAt: event.timestamp,
          message,
        },
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.waiting_cleared': {
      const { agentId } = event.payload
      const prev = state.agentRuntimeById[agentId]
      if (!prev) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      const next: AgentRuntimeSnapshot = {
        ...prev,
        waiting: undefined,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.permission_requested': {
      const request = event.payload
      const permissionRequestIdsByAgentId = state.channelPermissionRequestIdsByAgentId ?? {}
      const resolvedDecisionsById = state.resolvedChannelPermissionDecisionsById ?? {}
      const resolvedDecisionIdsByAgentId = state.resolvedChannelPermissionDecisionIdsByAgentId ?? {}
      const nextPendingIds = permissionRequestIdsByAgentId[request.agentId] ?? []
      const resolvedDecision = resolvedDecisionsById[request.requestId]
      const nextResolvedDecisionsById = { ...resolvedDecisionsById }
      const nextResolvedIdsByAgentId = { ...resolvedDecisionIdsByAgentId }
      if (resolvedDecision) {
        delete nextResolvedDecisionsById[request.requestId]
        const prevResolvedIds = nextResolvedIdsByAgentId[resolvedDecision.agentId] ?? []
        const filteredResolvedIds = prevResolvedIds.filter((id) => id !== request.requestId)
        if (filteredResolvedIds.length > 0) {
          nextResolvedIdsByAgentId[resolvedDecision.agentId] = filteredResolvedIds
        } else {
          delete nextResolvedIdsByAgentId[resolvedDecision.agentId]
        }
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        channelPermissionRequestsById: {
          ...state.channelPermissionRequestsById,
          [request.requestId]: request,
        },
        channelPermissionRequestIdsByAgentId: {
          ...permissionRequestIdsByAgentId,
          [request.agentId]: nextPendingIds.includes(request.requestId)
            ? nextPendingIds
            : [...nextPendingIds, request.requestId],
        },
        resolvedChannelPermissionDecisionsById: nextResolvedDecisionsById,
        resolvedChannelPermissionDecisionIdsByAgentId: nextResolvedIdsByAgentId,
      }
    }

    case 'agent.permission_resolved': {
      const { [event.payload.requestId]: _removed, ...rest } = state.channelPermissionRequestsById
      const nextPendingIdsByAgentId = { ...(state.channelPermissionRequestIdsByAgentId ?? {}) }
      const prevPendingIds = nextPendingIdsByAgentId[event.payload.agentId] ?? []
      const filteredPendingIds = prevPendingIds.filter((id) => id !== event.payload.requestId)
      if (filteredPendingIds.length > 0) {
        nextPendingIdsByAgentId[event.payload.agentId] = filteredPendingIds
      } else {
        delete nextPendingIdsByAgentId[event.payload.agentId]
      }

      const resolvedDecisionIdsByAgentId = state.resolvedChannelPermissionDecisionIdsByAgentId ?? {}
      const nextResolvedIds = resolvedDecisionIdsByAgentId[event.payload.agentId] ?? []
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        channelPermissionRequestsById: rest,
        channelPermissionRequestIdsByAgentId: nextPendingIdsByAgentId,
        resolvedChannelPermissionDecisionsById: {
          ...(state.resolvedChannelPermissionDecisionsById ?? {}),
          [event.payload.requestId]: {
            requestId: event.payload.requestId,
            agentId: event.payload.agentId,
            issueId: event.payload.issueId,
            behavior: event.payload.behavior,
          },
        },
        resolvedChannelPermissionDecisionIdsByAgentId: {
          ...resolvedDecisionIdsByAgentId,
          [event.payload.agentId]: nextResolvedIds.includes(event.payload.requestId)
            ? nextResolvedIds
            : [...nextResolvedIds, event.payload.requestId],
        },
      }
    }

    case 'agent.message_received': {
      const { agentId, direction } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const next: AgentRuntimeSnapshot = {
        ...(direction === 'to_agent' ? withoutTurnEnd(prev) : prev),
        lastMessageAt: event.timestamp,
        channelReply: direction === 'to_agent' ? undefined : prev.channelReply,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.channel_reply': {
      const { agentId, reply } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const next: AgentRuntimeSnapshot = {
        ...prev,
        channelReply: {
          ...reply,
          reportedAt: event.timestamp,
        },
        resolution:
          reply.kind === 'done'
            ? 'done'
            : reply.kind === 'needs_input'
              ? 'needs_input'
              : prev.resolution,
        resolutionUpdatedAt:
          reply.kind === 'done' || reply.kind === 'needs_input'
            ? event.timestamp
            : prev.resolutionUpdatedAt,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.model_set': {
      const { agentId, model, claudeSessionId, sessionModel, sessionHarness } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const nextSessionId = claudeSessionId === null
        ? undefined
        : claudeSessionId ?? prev.claudeSessionId
      const next: AgentRuntimeSnapshot = {
        // The turn belongs to its session: a resume keeps it, a new session does not.
        ...(prev.claudeSessionId && nextSessionId !== prev.claudeSessionId ? withoutTurnEnd(prev) : prev),
        model,
        claudeSessionId: nextSessionId,
        sessionModel: sessionModel ?? prev.sessionModel,
        sessionHarness: sessionHarness ?? prev.sessionHarness,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      let nextAgentIdBySessionId = state.agentIdBySessionId
      if (claudeSessionId !== undefined && nextSessionId !== prev.claudeSessionId) {
        if (prev.claudeSessionId && state.agentIdBySessionId[prev.claudeSessionId] === agentId) {
          const { [prev.claudeSessionId]: _removed, ...rest } = nextAgentIdBySessionId
          nextAgentIdBySessionId = rest
        }
        if (nextSessionId) {
          nextAgentIdBySessionId = { ...nextAgentIdBySessionId, [nextSessionId]: agentId }
        }
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
        agentIdBySessionId: nextAgentIdBySessionId,
      }
    }

    case 'agent.current_issue_set': {
      const { agentId, currentIssue } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const next: AgentRuntimeSnapshot = {
        ...prev,
        currentIssue,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.context_saturation_changed': {
      const { agentId, contextSaturatedAt } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const next: AgentRuntimeSnapshot = {
        ...prev,
        contextSaturatedAt,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.resolution_changed': {
      const { agentId, resolution, resolutionCount } = event.payload
      const prev = state.agentRuntimeById[agentId]
        ?? defaultRuntimeSnapshot(agentId, event.timestamp, event.sequence)
      const next: AgentRuntimeSnapshot = {
        ...prev,
        resolution,
        resolutionCount,
        resolutionUpdatedAt: event.timestamp,
        lastActivity: event.timestamp,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'agent.state_restored': {
      const { agentId, snapshot } = event.payload
      // Seed directly from the restored snapshot but use the new event's sequence
      // so downstream consumers key off a monotonic value.
      const next: AgentRuntimeSnapshot = {
        ...snapshot,
        updatedAtSequence: event.sequence,
      }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        agentRuntimeById: { ...state.agentRuntimeById, [agentId]: next },
      }
    }

    case 'activity.entry': {
      const entry = event.payload as Record<string, unknown>;
      const recent = state.recentActivity as Array<Record<string, unknown>>;
      const diagnostic = state.diagnosticActivity as Array<Record<string, unknown>>;
      const sameId = (candidate: Record<string, unknown>) => candidate.id === entry.id;
      const previous = recent.find(sameId) ?? diagnostic.find(sameId);
      const newEntry: Record<string, unknown> = { ...previous, id: entry.id, timestamp: event.timestamp, ...entry };
      // A same-id row may change audience (a failure that recovers), so it leaves the other slice.
      const others = (rows: Array<Record<string, unknown>>) => (rows.some(sameId) ? rows.filter(row => !sameId(row)) : rows);
      const isDiagnostic = audienceOf(newEntry) === 'diagnostic';
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        recentActivity: isDiagnostic ? others(recent) : [newEntry, ...others(recent)].slice(0, MAX_ACTIVITY_ENTRIES),
        diagnosticActivity: isDiagnostic ? [newEntry, ...others(diagnostic)].slice(0, MAX_DIAGNOSTIC_ENTRIES) : others(diagnostic),
      };
    }

    case 'activity.feed_row': {
      const { key, row } = event.payload as { key: string; row: FeedRow | null };
      const { [key]: _previous, ...rest } = state.activityFeedByKey;
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        activityFeedByKey: row ? { ...rest, [key]: row } : rest,
      };
    }

    case 'activity.detailed': {
      const entry = event.payload as Record<string, unknown>;
      const newEntry = { id: entry.id, timestamp: event.timestamp, ...entry };
      const updated = [newEntry, ...(state.detailedActivity as Array<Record<string, unknown>>)].slice(0, MAX_DETAILED_ENTRIES);
      return { ...state, sequence: Math.max(state.sequence, event.sequence), detailedActivity: updated };
    }

    case 'activity.tts': {
      const entry = event.payload as Record<string, unknown>;
      const newEntry = { id: entry.id, timestamp: event.timestamp, ...entry };
      const updated = [newEntry, ...(state.ttsActivity as Array<Record<string, unknown>>)].slice(0, MAX_TTS_ENTRIES);
      return { ...state, sequence: Math.max(state.sequence, event.sequence), ttsActivity: updated };
    }

    case 'dashboard.lifecycle_started': {
      const { reason, issueId, trigger } = event.payload as { reason: string; issueId: string | null; trigger: string };
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        dashboardLifecycle: {
          active: true,
          reason,
          issueId,
          trigger,
          startedAt: event.timestamp,
          completedAt: null,
          failedAt: null,
          error: null,
        },
      };
    }

    case 'dashboard.lifecycle_completed': {
      const { reason, issueId } = event.payload as { reason: string; issueId: string | null; durationMs: number };
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        dashboardLifecycle: {
          ...state.dashboardLifecycle,
          active: false,
          reason: reason ?? state.dashboardLifecycle.reason,
          issueId: issueId ?? state.dashboardLifecycle.issueId,
          completedAt: event.timestamp,
        },
      };
    }

    case 'dashboard.lifecycle_failed': {
      const { reason, issueId, error } = event.payload as { reason: string; issueId: string | null; error: string };
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        dashboardLifecycle: {
          ...state.dashboardLifecycle,
          active: false,
          reason: reason ?? state.dashboardLifecycle.reason,
          issueId: issueId ?? state.dashboardLifecycle.issueId,
          failedAt: event.timestamp,
          error,
        },
      };
    }

    case 'agent.turn_diff_completed': {
      const p = event.payload as {
        agentId: string
        turnId: string
        completedAt: string
        files: Array<{ path: string; kind?: string; additions?: number; deletions?: number }>
        totalFiles?: number
        filesTruncated?: boolean
        checkpointRef?: string
        assistantMessageId?: string
        checkpointTurnCount?: number
      }
      const existing = state.turnDiffSummariesByAgentId[p.agentId] ?? []
      const summary: TurnDiffSummary = {
        turnId: p.turnId,
        completedAt: p.completedAt,
        files: p.files,
        ...(p.totalFiles !== undefined ? { totalFiles: p.totalFiles } : {}),
        ...(p.filesTruncated !== undefined ? { filesTruncated: p.filesTruncated } : {}),
        checkpointRef: p.checkpointRef,
        assistantMessageId: p.assistantMessageId ?? undefined,
        checkpointTurnCount: p.checkpointTurnCount,
      }
      // Deduplicate by turnId — replace if exists, append otherwise
      const idx = existing.findIndex(s => s.turnId === p.turnId)
      const updated = trimTurnDiffSummaries(
        idx >= 0
          ? existing.map((s, i) => i === idx ? summary : s)
          : [...existing, summary]
      )
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        turnDiffSummariesByAgentId: {
          ...state.turnDiffSummariesByAgentId,
          [p.agentId]: updated,
        },
      }
    }

    case 'conversation.compacting_changed': {
      const { conversationName, compacting } = event.payload
      if (!compacting) {
        const { [conversationName]: _removed, ...rest } = state.conversationsCompactingByName
        return { ...state, conversationsCompactingByName: rest }
      }
      return {
        ...state,
        conversationsCompactingByName: { ...state.conversationsCompactingByName, [conversationName]: true },
      }
    }

    case 'conversation.created': {
      return { ...state, conversationsListRevision: state.conversationsListRevision + 1 }
    }

    case 'conversation.moved': {
      return { ...state, conversationsListRevision: state.conversationsListRevision + 1 }
    }

    case 'conversation.issue-linked': {
      return { ...state, conversationsListRevision: state.conversationsListRevision + 1 }
    }

    case 'conversation.title_changed': {
      return { ...state, conversationsListRevision: state.conversationsListRevision + 1 }
    }

    case 'conversation.pull_requests_changed': {
      return { ...state, conversationsListRevision: state.conversationsListRevision + 1 }
    }

    case 'conversation.schedules_changed': {
      return { ...state, conversationsListRevision: state.conversationsListRevision + 1 }
    }

    case 'conversation.permission_changed': {
      const { conversationName, waiting } = event.payload
      if (!waiting) {
        const { [conversationName]: _removed, ...rest } = state.conversationsAwaitingPermissionByName
        return { ...state, conversationsAwaitingPermissionByName: rest }
      }
      return {
        ...state,
        conversationsAwaitingPermissionByName: { ...state.conversationsAwaitingPermissionByName, [conversationName]: true },
      }
    }

    // ─── Scan events (PAN-457) ───────────────────────────────────────────────

    case 'scan.started': {
      const { mode, dirs } = event.payload
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        scanProgress: {
          active: true,
          mode,
          dirs,
          dirsProcessed: 0,
          dirsTotal: 0,
          sessionsFound: 0,
          elapsedMs: 0,
          inserted: 0,
          updated: 0,
          skipped: 0,
          errors: 0,
          durationMs: 0,
        },
      }
    }

    case 'scan.progress': {
      if (!state.scanProgress) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      const { dirsProcessed, dirsTotal, sessionsFound, elapsedMs } = event.payload
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        scanProgress: {
          ...state.scanProgress,
          dirsProcessed,
          dirsTotal,
          sessionsFound,
          elapsedMs,
        },
      }
    }

    case 'scan.complete': {
      if (!state.scanProgress) return { ...state, sequence: Math.max(state.sequence, event.sequence) }
      const { inserted, updated, skipped, errors, durationMs } = event.payload
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        scanProgress: {
          ...state.scanProgress,
          active: false,
          inserted,
          updated,
          skipped,
          errors,
          durationMs,
        },
      }
    }

    // ─── Enrich events (PAN-457) ─────────────────────────────────────────────

    case 'enrich.progress': {
      const { sessionId, level, model, cost, success, error } = event.payload
      const prev = state.enrichStats ?? { processed: 0, totalCost: 0, failures: 0, durationMs: 0 }
      const progress = { sessionId, level, model, cost, success, error, timestamp: event.timestamp }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        enrichStats: {
          processed: prev.processed + 1,
          totalCost: prev.totalCost + (success ? cost : 0),
          failures: prev.failures + (success ? 0 : 1),
          durationMs: 0,
        },
        enrichProgressBySessionId: upsertBoundedSessionProgress(state.enrichProgressBySessionId, progress),
      }
    }

    case 'enrich.complete': {
      const { processed, totalCost, failures, durationMs } = event.payload
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        enrichStats: { processed, totalCost, failures, durationMs },
        enrichProgressBySessionId: {},
      }
    }

    case 'embed.progress': {
      const { sessionId, model, success, error } = event.payload
      const progress = { sessionId, model, success, error, timestamp: event.timestamp }
      return {
        ...state,
        sequence: Math.max(state.sequence, event.sequence),
        embedProgressBySessionId: upsertBoundedSessionProgress(state.embedProgressBySessionId, progress),
      }
    }

    default: {
      void (event as never)
      return state
    }
  }
}

// ─── applyEvents — batch apply ───────────────────────────────────────────────

export function applyEvents(state: ReadModelState, events: DomainEvent[]): ReadModelState {
  return events.reduce(applyEvent, state)
}
