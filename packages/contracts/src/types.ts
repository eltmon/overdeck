import { Schema } from "effect"
import { BackendPane } from "./backend-pane"
import { DerivedIssueState } from "./derived-issue-state"
import { GitHubQuotaSnapshot } from "./github-quota"
import { PrStateView } from "./github-state"
import { PlanUsageSnapshot } from "./plan-usage"
import { ConversationSearchActivitySnapshot } from "./conversation-search-activity"

// ─── Primitives ───────────────────────────────────────────────────────────────

export const IssueId = Schema.String
export type IssueId = typeof IssueId.Type

export type PipelineBucket =
  | "in_flight"
  | "zombie_pr"
  | "post_merge_limbo"
  | "planned_backlog"
  | "clean_terminal"

export const MEMBERSHIP_UNAVAILABLE_REASONS = [
  "missing_issue_prefix",
  "repo_unavailable",
  "default_branch_unresolved",
  "forge_unavailable",
  // PAN-3527: the forge did not answer (rate limit, 5xx, timeout, network),
  // as opposed to `forge_unavailable`, where it answered "no". Ask again later.
  "forge_transient",
  "tracker_unconfigured",
  "gather_failed",
] as const
export type MembershipUnavailableReason = typeof MEMBERSHIP_UNAVAILABLE_REASONS[number]

export interface PipelineMembershipUnavailableBody {
  status: "unavailable"
  reason: MembershipUnavailableReason
  message: string
  projectKey: string
}

/**
 * PAN-3527 — the membership snapshot has not been gathered yet (a freshly
 * restarted server warming its cache). Sent with HTTP 503 and a `Retry-After`
 * header. Unlike `PipelineMembershipUnavailableBody` (a settled answer about
 * the project), this is a temporary state: callers retry it.
 */
export const PIPELINE_MEMBERSHIP_LOADING_CODE = "snapshot_loading" as const

export interface PipelineMembershipLoadingBody {
  status: "loading"
  code: typeof PIPELINE_MEMBERSHIP_LOADING_CODE
  error: string
  projectKey: string
}

/** Server-computed pipeline membership attached to dashboard issue DTOs. */
export interface IssuePipelineMembership {
  available?: boolean
  inPipeline: boolean
  bucket: PipelineBucket
  labelDrift: "stale_present" | "stale_absent" | null
}

export const AgentId = Schema.String
export type AgentId = typeof AgentId.Type

export const SequenceNumber = Schema.Number
export type SequenceNumber = typeof SequenceNumber.Type

// ─── Strict literal types (PAN-433) ──────────────────────────────────────────
// Safe because the read model only contains values from typed events or
// explicitly cleaned bootstrap data.

export const AgentStatus = Schema.Literals(["starting", "running", "stopped", "error", "unknown"])
export type AgentStatus = typeof AgentStatus.Type

export const Role = Schema.Literals(["plan", "work", "review", "test", "ship", "flywheel", "strike", "sequencer", "knowledge", "worker"])
export type Role = typeof Role.Type

export const AgentResolution = Schema.Literals(["working", "done", "needs_input", "stuck", "completed", "unclear", "abandoned", "api_error"])
export type AgentResolution = typeof AgentResolution.Type

// ─── Harness (PAN-636, PAN-1989) ─────────────────────────────────────────────
// Identifies which coding-agent harness an agent is running under.
// AgentSnapshot.runtime is left as Schema.optional(Schema.String) for forward
// compatibility (events from older readers may carry unknown values), but every
// consumer that branches on harness MUST go through getHarness() so unknown or
// legacy values normalize to 'claude-code'.
//
// PAN-5212 restored 'pi' (the Pi Coding Agent, `pi`) as its own harness. From
// PAN-1989 until PAN-5212 'pi' was folded into 'ohmypi'; the stored 'pi' rows
// all predate PAN-1989 and really ran on pi, so they now read as 'pi'.
// All new write sites use canonical harness literals.

export type Harness = 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity'

export const KNOWN_HARNESSES: ReadonlySet<string> = new Set<Harness>(['claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity'])

/**
 * Normalize a snapshot's runtime field to a known Harness value.
 * Unknown or missing values fall back to 'claude-code' (the default harness).
 */
export function getHarness(snapshot: { runtime?: string | undefined } | null | undefined): Harness {
  const raw = snapshot?.runtime
  if (raw && KNOWN_HARNESSES.has(raw)) {
    return raw as Harness
  }
  return 'claude-code'
}

// ─── Agent Runtime (PAN-800) ─────────────────────────────────────────────────
// High-frequency per-tool-call surface. Kept separate from AgentSnapshot because
// AgentSnapshot is the low-frequency lifecycle projection (config, status, cost)
// and merging them means every tool call re-diffs a giant object on the frontend.

export const Activity = Schema.Literals([
  "working",   // tool in flight, or tool completed <30s ago
  "thinking",  // no tool in flight, waiting for model
  "waiting",   // needs human (permission, answer, disambiguation)
  "idle",      // Stop hook fired, waiting for next turn
  "stopped",   // session ended
])
export type Activity = typeof Activity.Type

export const WaitingReason = Schema.Literals([
  "tool_permission",
  "user_question",
  "disambiguation",
  "other",
])
export type WaitingReason = typeof WaitingReason.Type

export const ClaudeChannelPermissionBehavior = Schema.Literals([
  "allow",
  "deny",
])
export type ClaudeChannelPermissionBehavior = typeof ClaudeChannelPermissionBehavior.Type

export const ThinkingState = Schema.Struct({
  since: Schema.String,        // ISO timestamp
  lastToolAt: Schema.String,   // timestamp of the tool that preceded this thinking state
})
export type ThinkingState = typeof ThinkingState.Type

export const WaitingState = Schema.Struct({
  reason: WaitingReason,
  startedAt: Schema.String,
  message: Schema.optional(Schema.String),
  notificationSent: Schema.optional(Schema.Boolean),
})
export type WaitingState = typeof WaitingState.Type

export const CHANNEL_REPLY_KIND_VALUES = ["status", "done", "needs_input"] as const
export const MAX_CHANNEL_REPLY_SUMMARY_LENGTH = 4 * 1024
export const MAX_CHANNEL_REPLY_ARTIFACT_REFS = 20
export const MAX_CHANNEL_REPLY_ARTIFACT_URI_LENGTH = 512
export const MAX_CHANNEL_REPLY_ARTIFACT_LABEL_LENGTH = 512
const CHANNEL_REPLY_ARTIFACT_URI_PATTERN = /^(?:file:\/\/|https:\/\/|\/)/

export const ChannelReplyKind = Schema.Literals(CHANNEL_REPLY_KIND_VALUES)
export type ChannelReplyKind = typeof ChannelReplyKind.Type

export function isChannelReplyKind(value: unknown): value is ChannelReplyKind {
  return typeof value === 'string' && CHANNEL_REPLY_KIND_VALUES.includes(value as ChannelReplyKind)
}

export const ChannelReplyArtifactRef = Schema.Struct({
  uri: Schema.String,
  label: Schema.optional(Schema.String),
})
export type ChannelReplyArtifactRef = typeof ChannelReplyArtifactRef.Type

export const AgentChannelReply = Schema.Struct({
  kind: ChannelReplyKind,
  summary: Schema.String,
  artifactRefs: Schema.Array(ChannelReplyArtifactRef),
  reportedAt: Schema.String,
})
export type AgentChannelReply = typeof AgentChannelReply.Type

export function normalizeChannelReplyPayload(
  payload: unknown,
  fieldPrefix = 'channel_reply',
): {
  kind: ChannelReplyKind
  summary: string
  artifactRefs: ChannelReplyArtifactRef[]
} {
  if (payload === null || typeof payload !== 'object') {
    throw new Error(`${fieldPrefix} payload must be an object`)
  }

  const source = payload as {
    kind?: unknown
    summary?: unknown
    artifactRefs?: unknown
  }

  if (!isChannelReplyKind(source.kind)) {
    throw new Error(`${fieldPrefix}.kind must be one of: ${CHANNEL_REPLY_KIND_VALUES.join(', ')}`)
  }

  if (typeof source.summary !== 'string') {
    throw new Error(`${fieldPrefix}.summary must be a non-empty string`)
  }
  const summary = source.summary.trim()
  if (summary.length === 0) {
    throw new Error(`${fieldPrefix}.summary must be a non-empty string`)
  }
  if (summary.length > MAX_CHANNEL_REPLY_SUMMARY_LENGTH) {
    throw new Error(
      `${fieldPrefix}.summary must be at most ${MAX_CHANNEL_REPLY_SUMMARY_LENGTH} characters`,
    )
  }

  if (source.artifactRefs !== undefined && !Array.isArray(source.artifactRefs)) {
    throw new Error(`${fieldPrefix}.artifactRefs must be an array when provided`)
  }
  const rawArtifactRefs = source.artifactRefs ?? []
  if (rawArtifactRefs.length > MAX_CHANNEL_REPLY_ARTIFACT_REFS) {
    throw new Error(
      `${fieldPrefix}.artifactRefs must contain at most ${MAX_CHANNEL_REPLY_ARTIFACT_REFS} entries`,
    )
  }

  const artifactRefs = rawArtifactRefs.map((item, index) => {
    if (item === null || typeof item !== 'object') {
      throw new Error(`${fieldPrefix}.artifactRefs[${index}] must be an object`)
    }
    const ref = item as { uri?: unknown; label?: unknown }
    if (typeof ref.uri !== 'string') {
      throw new Error(`${fieldPrefix}.artifactRefs[${index}].uri must be a non-empty string`)
    }
    const uri = ref.uri.trim()
    if (uri.length === 0) {
      throw new Error(`${fieldPrefix}.artifactRefs[${index}].uri must be a non-empty string`)
    }
    if (uri.length > MAX_CHANNEL_REPLY_ARTIFACT_URI_LENGTH) {
      throw new Error(
        `${fieldPrefix}.artifactRefs[${index}].uri must be at most ${MAX_CHANNEL_REPLY_ARTIFACT_URI_LENGTH} characters`,
      )
    }
    if (!CHANNEL_REPLY_ARTIFACT_URI_PATTERN.test(uri)) {
      throw new Error(
        `${fieldPrefix}.artifactRefs[${index}].uri must start with file://, https://, or /`,
      )
    }

    if (ref.label !== undefined && typeof ref.label !== 'string') {
      throw new Error(`${fieldPrefix}.artifactRefs[${index}].label must be a string when provided`)
    }
    const label = typeof ref.label === 'string' ? ref.label.trim() : undefined
    if (label !== undefined && label.length > MAX_CHANNEL_REPLY_ARTIFACT_LABEL_LENGTH) {
      throw new Error(
        `${fieldPrefix}.artifactRefs[${index}].label must be at most ${MAX_CHANNEL_REPLY_ARTIFACT_LABEL_LENGTH} characters`,
      )
    }

    return {
      uri,
      ...(label ? { label } : {}),
    }
  })

  return {
    kind: source.kind,
    summary,
    artifactRefs,
  }
}

export const AgentRuntimeSnapshot = Schema.Struct({
  id: AgentId,
  activity: Activity,
  lastActivity: Schema.String,                    // ISO timestamp of last event for this agent
  currentTool: Schema.optional(Schema.String),   // set when activity === "working"
  currentToolDescription: Schema.optional(Schema.String), // set alongside currentTool when activity === "working"
  toolStartedAt: Schema.optional(Schema.String), // PAN-5342: set by PreToolUse, cleared by PostToolUse and every non-working activity
  thinking: Schema.optional(ThinkingState),       // set when activity === "thinking"
  waiting: Schema.optional(WaitingState),         // set when activity === "waiting"
  turnEndedAt: Schema.optional(Schema.String),    // PAN-7710: the agent really ended its turn then; gone once it works again
  claudeSessionId: Schema.optional(Schema.String),
  sessionModel: Schema.optional(Schema.String),
  sessionHarness: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  lastMessageAt: Schema.optional(Schema.String),  // last user→agent message delivered
  // Last structured Claude Code Channels reply emitted by the work agent.
  channelReply: Schema.optional(AgentChannelReply),
  // Lifecycle resolution signal emitted by work-agent-stop-hook. Values mirror
  // AgentResolution so the enrichment poller can consume this as input.
  resolution: Schema.optional(AgentResolution),
  resolutionCount: Schema.optional(Schema.Number),
  resolutionUpdatedAt: Schema.optional(Schema.String),
  // For specialists: the issue currently being processed.
  currentIssue: Schema.optional(IssueId),
  // Set while the agent's recent terminal tail shows a hard context-window overflow.
  contextSaturatedAt: Schema.optional(Schema.String),
  updatedAtSequence: SequenceNumber,              // event sequence that produced this snapshot
})
export type AgentRuntimeSnapshot = typeof AgentRuntimeSnapshot.Type

export const ChannelPermissionRequestSnapshot = Schema.Struct({
  requestId: Schema.String,
  agentId: AgentId,
  issueId: Schema.optional(IssueId),
  toolName: Schema.String,
  description: Schema.String,
  inputPreview: Schema.String,
  createdAt: Schema.String,
})
export type ChannelPermissionRequestSnapshot = typeof ChannelPermissionRequestSnapshot.Type

// ─── Agent ────────────────────────────────────────────────────────────────────

/** PAN-4371 — advisory Jev reading of why an idle agent ended its turn. kind is a string (append-only store). */
export const TurnEndAssessment = Schema.Struct({
  kind: Schema.String,
  confidence: Schema.Number,
  needsAnswer: Schema.Boolean,
  model: Schema.String,
})
export type TurnEndAssessment = typeof TurnEndAssessment.Type

export const AgentSnapshot = Schema.Struct({
  id: AgentId,
  issueId: IssueId,
  workspace: Schema.optional(Schema.String),
  runtime: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  status: AgentStatus,
  startedAt: Schema.optional(Schema.String),
  lastActivity: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  costSoFar: Schema.optional(Schema.Number),
  sessionId: Schema.optional(Schema.String),
  startedBy: Schema.optional(Schema.String),
  role: Schema.optional(Role),
  phase: Schema.optional(Schema.String),
  workType: Schema.optional(Schema.String),
  roleRunHead: Schema.optional(Schema.String),
  /** The agent has a live pane on its terminal backend (Herdr or tmux). */
  hasLivePane: Schema.optional(Schema.Boolean),
  /**
   * @deprecated Misnamed alias of `hasLivePane`: true for a live pane on either
   * backend, not only a tmux session. Still populated for compatibility (#4105).
   */
  hasLiveTmuxSession: Schema.optional(Schema.Boolean),
  stoppedByUser: Schema.optional(Schema.Boolean),
  paused: Schema.optional(Schema.Boolean),
  pausedReason: Schema.optional(Schema.String),
  pausedAt: Schema.optional(Schema.String),
  troubled: Schema.optional(Schema.Boolean),
  troubledAt: Schema.optional(Schema.String),
  consecutiveFailures: Schema.optional(Schema.Number),
  firstFailureInRunAt: Schema.optional(Schema.String),
  lastFailureAt: Schema.optional(Schema.String),
  lastFailureReason: Schema.optional(Schema.String),
  lastFailureNextRetryAt: Schema.optional(Schema.String),
  runtimeState: Schema.optional(Schema.String),
  // Enrichment fields (PAN-440)
  hasPendingQuestion: Schema.optional(Schema.Boolean),
  pendingQuestionCount: Schema.optional(Schema.Number),
  pendingQuestionPrompt: Schema.optional(Schema.String),
  pendingQuestionReason: Schema.optional(Schema.String),
  /** PAN-7057 — when the tool call behind the permission prompt on the agent's screen was asked for. */
  approvalWaitingSince: Schema.optional(Schema.String),
  // PAN-1520 — unified pending-input surfaces. `pendingInputKinds` lists every
  // active blocking surface (askUserQuestion, permissionRequest, exitPlanMode,
  // enterPlanMode, sessionResume). `pendingInputCount` is the count.
  pendingInputCount: Schema.optional(Schema.Number),
  pendingInputKinds: Schema.optional(Schema.Array(Schema.String)),
  // PAN-1520 — payload for an active AskUserQuestion the operator can answer
  // by clicking an option button in the conversation panel.
  pendingAskUserQuestion: Schema.optional(Schema.Struct({
    toolUseId: Schema.String,
    askedAt: Schema.String,
    questions: Schema.Array(Schema.Struct({
      question: Schema.String,
      context: Schema.optional(Schema.String),
      header: Schema.optional(Schema.String),
      multiSelect: Schema.optional(Schema.Boolean),
      options: Schema.Array(Schema.Struct({
        label: Schema.String,
        description: Schema.optional(Schema.String),
      })),
    })),
  })),
  // PAN-1520 (FR-1) — plan markdown for a pending ExitPlanMode so the operator
  // can approve/reject from a dashboard modal instead of only the terminal.
  pendingProposedPlan: Schema.optional(Schema.Struct({
    toolUseId: Schema.String,
    askedAt: Schema.String,
    plan: Schema.String,
  })),
  resolution: Schema.optional(AgentResolution),
  resolutionCount: Schema.optional(Schema.Number),
  turnEndAssessment: Schema.optional(TurnEndAssessment),
  // PAN-4849 — open Deft `external` escalations: a quiet indicator, not pending input.
  deftExternalEscalations: Schema.optional(Schema.Number),
})
export type AgentSnapshot = typeof AgentSnapshot.Type

// ─── Review / Pipeline ────────────────────────────────────────────────────────

/** PAN-3151: A recorded cycle in the review convergence tracking series */




// ─── Turn Diff ───────────────────────────────────────────────────────────────

export const TurnDiffFileChange = Schema.Struct({
  path: Schema.String,
  kind: Schema.optional(Schema.String),
  additions: Schema.optional(Schema.Number),
  deletions: Schema.optional(Schema.Number),
})
export type TurnDiffFileChange = typeof TurnDiffFileChange.Type

export const TurnDiffSummary = Schema.Struct({
  turnId: Schema.String,
  completedAt: Schema.String,
  status: Schema.optional(Schema.String),
  files: Schema.Array(TurnDiffFileChange),
  /** PAN-6483: the file count before `files` was capped; set only when capped. */
  totalFiles: Schema.optional(Schema.Number),
  /** PAN-6483: true when `files` holds only the first 50 changed files. */
  filesTruncated: Schema.optional(Schema.Boolean),
  checkpointRef: Schema.optional(Schema.String),
  assistantMessageId: Schema.optional(Schema.String),
  checkpointTurnCount: Schema.optional(Schema.Number),
})
export type TurnDiffSummary = typeof TurnDiffSummary.Type

// ─── Dashboard Snapshot ──────────────────────────────────────────────────────

export const ScanProgressSnapshot = Schema.Struct({
  active: Schema.Boolean,
  mode: Schema.Literals(['targeted', 'watched', 'system']),
  dirs: Schema.Array(Schema.String),
  dirsProcessed: Schema.Number,
  dirsTotal: Schema.Number,
  sessionsFound: Schema.Number,
  elapsedMs: Schema.Number,
  inserted: Schema.Number,
  updated: Schema.Number,
  skipped: Schema.Number,
  errors: Schema.Number,
  durationMs: Schema.Number,
})
export type ScanProgressSnapshot = typeof ScanProgressSnapshot.Type

export const EnrichStatsSnapshot = Schema.Struct({
  processed: Schema.Number,
  totalCost: Schema.Number,
  failures: Schema.Number,
  durationMs: Schema.Number,
})
export type EnrichStatsSnapshot = typeof EnrichStatsSnapshot.Type

export const EnrichProgressSnapshot = Schema.Struct({
  sessionId: Schema.Number,
  level: Schema.Number,
  model: Schema.String,
  cost: Schema.Number,
  success: Schema.Boolean,
  error: Schema.optional(Schema.String),
  timestamp: Schema.String,
})
export type EnrichProgressSnapshot = typeof EnrichProgressSnapshot.Type

export const EmbedProgressSnapshot = Schema.Struct({
  sessionId: Schema.Number,
  model: Schema.String,
  success: Schema.Boolean,
  error: Schema.optional(Schema.String),
  timestamp: Schema.String,
})
export type EmbedProgressSnapshot = typeof EmbedProgressSnapshot.Type

export const ProjectCiSuite = Schema.Struct({
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  htmlUrl: Schema.optional(Schema.String),
  /** GitHub's suite/run update time, used to reject delayed same-SHA events. */
  observedAt: Schema.optional(Schema.String),
})
export type ProjectCiSuite = typeof ProjectCiSuite.Type

export const ProjectCiSnapshot = Schema.Struct({
  projectKey: Schema.String,
  repo: Schema.String,
  branch: Schema.String,
  headSha: Schema.String,
  /** suiteId → suite. Only GitHub Actions suites ever appear here. */
  suites: Schema.Record(Schema.String, ProjectCiSuite),
  /** Newest `observedAt` folded into this record. */
  updatedAt: Schema.String,
  /** From before the last start, until GitHub is asked: only to be shown (PAN-7660). */
  lastKnown: Schema.optional(Schema.Boolean),
})
export type ProjectCiSnapshot = typeof ProjectCiSnapshot.Type

// ─── Project Deploy (PAN-3751) ───────────────────────────────────────────────

/**
 * Where an in-flight dashboard self-deploy (`pan reload`) stands.
 *
 * `building` the reload holds the restart lock and is building from origin/main;
 * `awaiting-approval` the build is ready and the reload waits on the restart gate;
 * `restarting` the operator approved and the old dashboard is being replaced;
 * `failed` the last reload recorded a failure (visible for a short window).
 */
export const ProjectDeployPhase = Schema.Literals(["building", "awaiting-approval", "restarting", "failed"])
export type ProjectDeployPhase = typeof ProjectDeployPhase.Type

/**
 * One project's deploy, derived on the server from live runtime files: the
 * restart lock, the restart gate, the restart-status journal and the reload
 * process's own stdout. Nothing here is stored; a server restart re-derives it.
 */
export const ProjectDeploySnapshot = Schema.Struct({
  projectKey: Schema.String,
  trigger: Schema.String,
  phase: ProjectDeployPhase,
  /** The deploying process, while it is alive. */
  pid: Schema.optional(Schema.Number),
  /** When the server first observed this deploy (for `failed`, when it failed). */
  startedAt: Schema.String,
  error: Schema.optional(Schema.String),
  /** The reload's output file, when its stdout is a regular file. */
  logPath: Schema.optional(Schema.String),
  /** Last lines of `logPath`. */
  logTail: Schema.optional(Schema.Array(Schema.String)),
})
export type ProjectDeploySnapshot = typeof ProjectDeploySnapshot.Type

/**
 * PAN-5342 — the safe-shutdown drain, derived each tick by the dashboard's
 * drain service and emitted in-memory only (`system.shutdown_changed`).
 * The only stored shutdown state is `<OVERDECK_HOME>/shutdown.json`.
 */
export const ShutdownPhase = Schema.Literals(["draining", "waiting-for-writers", "verifying", "complete"])
export type ShutdownPhase = typeof ShutdownPhase.Type
export const ShutdownPendingSession = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["agent", "conversation"]),
  label: Schema.String,
  issueId: Schema.optional(Schema.String),
  conversationName: Schema.optional(Schema.String),
  /** Runtime activity, or "unknown" when the session has no runtime snapshot. */
  activity: Schema.String,
  tool: Schema.optional(Schema.String),
  toolDescription: Schema.optional(Schema.String),
  toolStartedAt: Schema.optional(Schema.String),
})
export type ShutdownPendingSession = typeof ShutdownPendingSession.Type
export const ShutdownWriter = Schema.Struct({
  kind: Schema.Literals(["auto-merge", "post-merge", "verification"]),
  label: Schema.String,
  startedAt: Schema.optional(Schema.String),
})
export type ShutdownWriter = typeof ShutdownWriter.Type
export const ShutdownSnapshot = Schema.Struct({
  phase: ShutdownPhase,
  startedAt: Schema.String,
  deadlineAt: Schema.String,
  overdue: Schema.Boolean,
  reboot: Schema.Boolean,
  force: Schema.Literals(["never", "at-deadline", "now"]),
  pending: Schema.Array(ShutdownPendingSession),
  writers: Schema.Array(ShutdownWriter),
  stoppedCount: Schema.Number,
  warnings: Schema.Array(Schema.String),
})
export type ShutdownSnapshot = typeof ShutdownSnapshot.Type

// ─── Restart Gate (PAN-3729) ─────────────────────────────────────────────────

/** What kind of process asked for the voluntary dashboard restart. */
export const RestartGateKind = Schema.Literals(["deploy", "reload", "restart"])
export type RestartGateKind = typeof RestartGateKind.Type

/**
 * One live restart request. `requesterId` is stable for a single requester
 * invocation (e.g. `deploy:PAN-3724:<pid>`), so a re-poll refreshes the same
 * row instead of adding another.
 */
export const RestartGateRequest = Schema.Struct({
  requesterId: Schema.String,
  kind: RestartGateKind,
  reason: Schema.String,
  builtSha: Schema.optional(Schema.String),
  requestedAt: Schema.String,
})
export type RestartGateRequest = typeof RestartGateRequest.Type

/**
 * How the last approval cycle ended, when the ending is worth telling the
 * operator about (PAN-3731). Present only inside the brief window after it
 * happened, so the banner can explain a click that restarted nothing.
 *
 * `pruned-unclaimed` — an approved epoch expired with nobody left to perform
 * the restart: every requester died before claiming, or a claimant lapsed and
 * the rest gave up. Either way nothing was restarted.
 */
export const RestartGateOutcome = Schema.Struct({
  type: Schema.Literals(["pruned-unclaimed"]),
  at: Schema.String,
})
export type RestartGateOutcome = typeof RestartGateOutcome.Type

/**
 * The operator restart hold (PAN-5007), set by `pan restart hold` and lifted by
 * `pan restart release` or its `until` time. While it is active every reload,
 * restart and restart-gate approval refuses.
 */
export const RestartHold = Schema.Struct({
  reason: Schema.String,
  who: Schema.String,
  setAt: Schema.String,
  until: Schema.optional(Schema.String),
})
export type RestartHold = typeof RestartHold.Type

/**
 * The operator-facing view of the restart gate — identical to the body of
 * `GET /api/restart-gate`, so the banner and the CLI read the same shape.
 *
 * `idle` no live requests; `pending` requests are waiting for approval;
 * `approved` the operator approved an epoch that nobody has claimed yet;
 * `claimed` one requester holds the exclusive right to perform the restart.
 * `restartHold` is present while an operator restart hold is active.
 */
export const RestartGateSnapshot = Schema.Struct({
  status: Schema.Literals(["idle", "pending", "approved", "claimed"]),
  pending: Schema.Array(RestartGateRequest),
  lastOutcome: Schema.optional(RestartGateOutcome),
  restartHold: Schema.optional(RestartHold),
})
export type RestartGateSnapshot = typeof RestartGateSnapshot.Type

// ─── Dashboard Snapshot ──────────────────────────────────────────────────────

/** PAN-7690: a repository whose list of tickets is not read to its end yet. What is shown of it is not all. */
export const TicketsBeingRead = Schema.Struct({
  /** As `owner/name`. */
  repository: Schema.String,
  /** What the ids of its tickets begin with, such as `PAN`. */
  prefix: Schema.String,
  /** The projects with these tickets. */
  projectKeys: Schema.Array(Schema.String),
  /** How many are there. 0: the list was not begun. */
  read: Schema.Number,
  /** How many there are; null when GitHub did not say it yet. */
  total: Schema.NullOr(Schema.Number),
})
export type TicketsBeingRead = typeof TicketsBeingRead.Type

export const DashboardSnapshot = Schema.Struct({
  sequence: SequenceNumber,
  agents: Schema.Array(AgentSnapshot),
  specialists: Schema.Array(Schema.Unknown),
  /** PAN-3917 FR-6: the derived pipeline state of every known issue. */
  derivedIssueStates: Schema.Array(DerivedIssueState),
  /** PAN-3917 FR-12: every live agent pane the terminal backend reports. */
  backendPanes: Schema.Array(BackendPane),
  issues: Schema.Array(Schema.Unknown),  // Issues are complex — pass through unvalidated
  /** PAN-7690: the lists of tickets that are not read to their end; derived, never stored. */
  ticketsBeingRead: Schema.optional(Schema.Array(TicketsBeingRead)),
  recentActivity: Schema.optional(Schema.Array(Schema.Unknown)),
  resources: Schema.optional(Schema.Unknown),
  memory: Schema.optional(Schema.Unknown),
  agentRuntimeById: Schema.optional(Schema.Record(Schema.String, AgentRuntimeSnapshot)),
  channelPermissionRequests: Schema.optional(Schema.Array(ChannelPermissionRequestSnapshot)),
  scanProgress: Schema.optional(Schema.NullOr(ScanProgressSnapshot)),
  enrichStats: Schema.optional(Schema.NullOr(EnrichStatsSnapshot)),
  enrichProgressBySessionId: Schema.optional(Schema.Record(Schema.String, EnrichProgressSnapshot)),
  embedProgressBySessionId: Schema.optional(Schema.Record(Schema.String, EmbedProgressSnapshot)),
  ciByProjectKey: Schema.optional(Schema.Record(Schema.String, ProjectCiSnapshot)),
  restartGate: Schema.optional(RestartGateSnapshot),
  /** PAN-4264 — GitHub API quota use, samples and pauses; derived, never stored. */
  githubQuota: Schema.optional(GitHubQuotaSnapshot),
  /** PAN-6698 — open pull requests in the GitHub state store; derived, never stored. */
  githubPrs: Schema.optional(Schema.Record(Schema.String, PrStateView)),
  /** PAN-6054 — subscription plan usage per provider and account; derived, never stored. */
  planUsage: Schema.optional(PlanUsageSnapshot),
  /** PAN-3751 — in-flight deploys keyed by project key. */
  deployByProjectKey: Schema.optional(Schema.Record(Schema.String, ProjectDeploySnapshot)),
  shutdown: Schema.optional(Schema.NullOr(ShutdownSnapshot)), // PAN-5342
  conversationSearchActivity: Schema.optional(Schema.NullOr(ConversationSearchActivitySnapshot)), // PAN-5609
  timestamp: Schema.String,
})
export type DashboardSnapshot = typeof DashboardSnapshot.Type

// ─── Resource Stats ──────────────────────────────────────────────────────────

export const ResourceStats = Schema.Struct({
  containers: Schema.Array(Schema.Struct({
    name: Schema.String,
    cpu: Schema.optional(Schema.String),
    mem: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
  })),
})
export type ResourceStats = typeof ResourceStats.Type

// ─── Session Tree (PAN-821) ──────────────────────────────────────────────────

export const SessionNodePresence = Schema.Literals(["active", "idle", "suspended", "ended"])
export type SessionNodePresence = typeof SessionNodePresence.Type

export const SessionNodeType = Schema.Literals([
  "planning",
  "work",
  "knowledge",
  "strike",
  "lint",
  "review",
  "reviewer",
  "test",
  "ship",
  "merge",
  "legacy",
])
export type SessionNodeType = typeof SessionNodeType.Type

export const ReviewerRoundSummary = Schema.Struct({
  round: Schema.Number,
  status: Schema.optional(Schema.String),
  reviewResult: Schema.optional(Schema.String),
  startedAt: Schema.optional(Schema.String),
  endedAt: Schema.optional(Schema.String),
  durationSec: Schema.optional(Schema.Number),
  cost: Schema.optional(Schema.Number),
  findings: Schema.optional(Schema.Number),
  summary: Schema.optional(Schema.String),
})
export type ReviewerRoundSummary = typeof ReviewerRoundSummary.Type

export const ReviewerRoundMetadata = Schema.Struct({
  roundCount: Schema.Number,
  latestRound: Schema.Number,
  latestStatus: Schema.optional(Schema.String),
  latestReviewResult: Schema.optional(Schema.String),
  history: Schema.Array(ReviewerRoundSummary),
})
export type ReviewerRoundMetadata = typeof ReviewerRoundMetadata.Type

// One row of a percentage-distribution model origin (PAN-2053). `lo`/`hi` are the
// half-open bucket band [lo, hi) the entry owns; `chosen` marks the selected one.
export const ModelOriginEntry = Schema.Struct({
  model: Schema.String,
  weight: Schema.Number,
  lo: Schema.Number,
  hi: Schema.Number,
  chosen: Schema.Boolean,
})
export type ModelOriginEntry = typeof ModelOriginEntry.Type

// Read-only "which model & why" derivation shown in the agent right-click MODEL
// inspector (PAN-2053). Present only when the agent's role uses a percentage
// distribution; absent for scalar/single-model roles.
export const ModelOrigin = Schema.Struct({
  // The exact spawn key whose bucket selected the model (`${role}:${issueId}`).
  spawnKey: Schema.String,
  // The chosen model id.
  resolved: Schema.String,
  // Deterministic bucket for this key, in [0, total).
  bucket: Schema.Number,
  // Number of buckets = sum of weights (100 when the distribution is percentages).
  total: Schema.Number,
  distribution: Schema.Array(ModelOriginEntry),
})
export type ModelOrigin = typeof ModelOrigin.Type

export const SessionNode = Schema.Struct({
  type: SessionNodeType,
  role: Schema.optional(Schema.String),
  sessionId: Schema.String,
  tmuxSession: Schema.optional(Schema.String),
  model: Schema.String,
  // Harness that spawned the session (claude-code | pi | codex). Pi/codex run
  // `--mode rpc` with no TUI, so their terminal pane streams raw RPC protocol —
  // the SessionPanel uses this to show a notice instead, and to gate live
  // message streaming. Optional for backward compatibility with older payloads.
  harness: Schema.optional(Schema.String),
  startedAt: Schema.String,
  endedAt: Schema.optional(Schema.String),
  planningComplete: Schema.optional(Schema.Boolean),
  duration: Schema.NullOr(Schema.Number),
  status: AgentStatus,
  hasJsonl: Schema.optional(Schema.Boolean),
  transcript: Schema.optional(Schema.String),
  presence: SessionNodePresence,
  awaitingInput: Schema.optional(Schema.Boolean),
  awaitingInputPrompt: Schema.optional(Schema.String),
  awaitingInputReason: Schema.optional(Schema.String),
  /** Which blocking surfaces are open — names the wait in the node's indicator. */
  pendingInputKinds: Schema.optional(Schema.Array(Schema.String)),
  /** PAN-7454: background commands an idle live agent still has running. */
  runningBackgroundTaskCount: Schema.optional(Schema.Number),
  roundMetadata: Schema.optional(ReviewerRoundMetadata),
  deliveryMethod: Schema.optional(Schema.Literals(['auto', 'channels', 'tmux', 'supervisor'])),
  // PAN-3917: the pause and troubled gates are gone with the agent mirror, and
  // so is the mail queue they fed. A node's state is the backend pane's.
  // PAN-2053: read-only model-origin for the right-click MODEL inspector. Set
  // only when the agent's role uses a weighted model distribution.
  modelOrigin: Schema.optional(ModelOrigin),
})
export type SessionNode = typeof SessionNode.Type

export const FeatureNode = Schema.Struct({
  issueId: IssueId,
  title: Schema.String,
  sessions: Schema.Array(SessionNode),
})
export type FeatureNode = typeof FeatureNode.Type

export const ProjectSessionTree = Schema.Struct({
  projectKey: Schema.String,
  features: Schema.Array(FeatureNode),
  /** PAN-7164: the project did not answer in time; this is its last good tree, read at `since` (null: none yet). */
  stale: Schema.optional(Schema.Struct({ since: Schema.NullOr(Schema.String) })),
})
export type ProjectSessionTree = typeof ProjectSessionTree.Type

// ─── Discovered Sessions (PAN-457) ───────────────────────────────────────────

/** Snapshot of a discovered session for RPC responses and frontend display */
export const DiscoveredSessionSnapshot = Schema.Struct({
  id: Schema.Number,
  jsonlPath: Schema.String,
  harness: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  workspacePath: Schema.optional(Schema.String),
  workspaceHash: Schema.optional(Schema.String),
  messageCount: Schema.Number,
  firstTs: Schema.optional(Schema.String),
  lastTs: Schema.optional(Schema.String),
  modelsUsed: Schema.Array(Schema.String),
  primaryModel: Schema.optional(Schema.String),
  tokenInput: Schema.Number,
  tokenOutput: Schema.Number,
  estimatedCost: Schema.Number,
  toolsUsed: Schema.Array(Schema.String),
  filesTouched: Schema.Array(Schema.String),
  tags: Schema.Array(Schema.String),
  summary: Schema.optional(Schema.String),
  summaryDetailed: Schema.optional(Schema.String),
  // Tracked conversation this session belongs to, when the session id matches a
  // conversation in the DB (joined via conversation_files).
  conversationId: Schema.optional(Schema.String),
  conversationName: Schema.optional(Schema.String),
  conversationTitle: Schema.optional(Schema.String),
  enrichmentLevel: Schema.Number,
  enrichmentModel: Schema.optional(Schema.String),
  enrichedAt: Schema.optional(Schema.String),
  enrichmentFailed: Schema.Boolean,
  overdeckManaged: Schema.Boolean,
  panIssueId: Schema.optional(Schema.String),
  panAgentId: Schema.optional(Schema.String),
  scannedAt: Schema.String,
})
export type DiscoveredSessionSnapshot = typeof DiscoveredSessionSnapshot.Type

// ─── Unified Sessions Feed (PAN-1917) ────────────────────────────────────────

export const SessionsFeedSource = Schema.Literals(['discovered', 'managed-archived'])
export type SessionsFeedSource = typeof SessionsFeedSource.Type

export const SessionsFeedRowSnapshot = Schema.Struct({
  id: Schema.Number,
  source: SessionsFeedSource,
  discoveredId: Schema.optional(Schema.Number),
  jsonlPath: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  workspacePath: Schema.optional(Schema.String),
  messageCount: Schema.Number,
  firstTs: Schema.optional(Schema.String),
  lastTs: Schema.optional(Schema.String),
  primaryModel: Schema.optional(Schema.String),
  tokenInput: Schema.Number,
  tokenOutput: Schema.Number,
  estimatedCost: Schema.Number,
  tags: Schema.Array(Schema.String),
  summary: Schema.optional(Schema.String),
  enrichmentLevel: Schema.Number,
  enrichmentFailed: Schema.Boolean,
  overdeckManaged: Schema.Boolean,
  panIssueId: Schema.optional(Schema.String),
  archivedAt: Schema.optional(Schema.String),
  conversationId: Schema.optional(Schema.String),
  conversationName: Schema.optional(Schema.String),
  conversationTitle: Schema.optional(Schema.String),
  harness: Schema.optional(Schema.String),
})
export type SessionsFeedRowSnapshot = typeof SessionsFeedRowSnapshot.Type

const SessionsFeedFacetBucketString = Schema.Struct({
  value: Schema.String,
  count: Schema.Number,
})

const SessionsFeedFacetBucketNumber = Schema.Struct({
  value: Schema.Number,
  count: Schema.Number,
})

export const SessionsFeedFacetsSnapshot = Schema.Struct({
  primaryModels: Schema.Array(SessionsFeedFacetBucketString),
  tags: Schema.Array(SessionsFeedFacetBucketString),
  tools: Schema.Array(SessionsFeedFacetBucketString),
  files: Schema.Array(SessionsFeedFacetBucketString),
  enrichmentLevels: Schema.Array(SessionsFeedFacetBucketNumber),
  timeBuckets: Schema.Array(Schema.Struct({
    value: Schema.Literals(['24h', '7d', '30d', 'older']),
    count: Schema.Number,
  })),
  costBuckets: Schema.Array(Schema.Struct({
    value: Schema.Literals(['<$0.10', '$0.10-1', '$1-10', '>$10']),
    count: Schema.Number,
  })),
  sources: Schema.Array(Schema.Struct({
    value: SessionsFeedSource,
    count: Schema.Number,
  })),
})
export type SessionsFeedFacetsSnapshot = typeof SessionsFeedFacetsSnapshot.Type

/** Filter parameters for conversation search */
export const ConversationFilter = Schema.Struct({
  harness: Schema.optional(Schema.String),
  workspacePath: Schema.optional(Schema.String),
  primaryModel: Schema.optional(Schema.String),
  managed: Schema.optional(Schema.Boolean),
  unmanaged: Schema.optional(Schema.Boolean),
  since: Schema.optional(Schema.String),
  before: Schema.optional(Schema.String),
  after: Schema.optional(Schema.String),
  minCost: Schema.optional(Schema.Number),
  maxCost: Schema.optional(Schema.Number),
  minMessages: Schema.optional(Schema.Number),
  tags: Schema.optional(Schema.Array(Schema.String)),
  tools: Schema.optional(Schema.Array(Schema.String)),
  files: Schema.optional(Schema.Array(Schema.String)),
  issueId: Schema.optional(Schema.String),
  enrichmentLevel: Schema.optional(Schema.Number),
  enriched: Schema.optional(Schema.Boolean),
  notEnriched: Schema.optional(Schema.Boolean),
  query: Schema.optional(Schema.String),
  semantic: Schema.optional(Schema.Boolean),
  similarTo: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
  offset: Schema.optional(Schema.Number),
  format: Schema.optional(Schema.Literals(['table', 'json', 'brief', 'ids'])),
})
export type ConversationFilter = typeof ConversationFilter.Type

/** Aggregate cost breakdown for conversations */
export const ConversationCostSummary = Schema.Struct({
  groupBy: Schema.Literals(['workspace', 'model', 'day', 'month']),
  entries: Schema.Array(Schema.Struct({
    key: Schema.String,
    totalCost: Schema.Number,
    sessionCount: Schema.Number,
    totalTokensIn: Schema.Number,
    totalTokensOut: Schema.Number,
  })),
  grandTotal: Schema.Number,
  totalTokensIn: Schema.Number,
  totalTokensOut: Schema.Number,
})
export type ConversationCostSummary = typeof ConversationCostSummary.Type

/** Scan result summary */
export const ScanResult = Schema.Struct({
  inserted: Schema.Number,
  updated: Schema.Number,
  skipped: Schema.Number,
  errors: Schema.Number,
  durationMs: Schema.Number,
})
export type ScanResult = typeof ScanResult.Type
