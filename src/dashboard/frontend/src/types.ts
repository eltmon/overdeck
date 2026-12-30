import type { AgentState as BackendPaneStateName, DiskBreakdownSnapshot, IssuePipelineMembership, IssueState as DerivedIssueStateName, TerminalHandle } from '@overdeck/contracts';

export type {
  AgentHealthSnapshot as AgentHealth,
  SystemHealthConsumer,
  SystemHealthSnapshot,
} from '@overdeck/contracts';

export interface LinearProject {
  id: string;
  name: string;
  color: string;
  icon?: string;
}

export type IssueSource = 'linear' | 'github' | 'gitlab' | 'jira' | 'rally';

export interface Issue {
  id: string;
  identifier: string;
  title: string;
  description?: string;
  /** PAN-6446/PAN-6485: true when `description` is a 512-character list prefix; `GET /api/issues/:id` has the full text. */
  descriptionTruncated?: boolean;
  status: string;
  stateType?: string;  // Linear state type (backlog, unstarted, started, completed, canceled)
  priority: number;
  assignee?: {
    name: string;
    email: string;
  };
  labels: string[];
  url: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;  // ISO timestamp when issue was completed/canceled
  project?: LinearProject;
  source?: IssueSource;
  sourceRepo?: string;
  state?: CanonicalState;  // Canonical issue state (e.g. 'canceled', 'done')
  shadowStatus?: 'open' | 'in_progress' | 'closed';  // Shadow mode status tracking
  targetCanonicalState?: CanonicalState;  // Explicit column placement from drag-drop
  shadowedAt?: string;  // When shadow state was created
  parentRef?: string;  // Parent issue FormattedID (e.g., "F1234") for Rally hierarchy
  artifactType?: string;  // Rally artifact type (e.g., "HierarchicalRequirement", "PortfolioItem/Feature")
  rawTrackerState?: string;  // Original Rally state name (e.g., "Discovering", "In-Progress")
  derivedStatus?: string;  // Computed from children: 'in_progress' | 'closed'
  shadowTrackerStatus?: string;  // What the tracker actually says (from shadow state cache)
  totalChildCount?: number;  // Total children across all columns
  completedChildCount?: number;  // Children in Done state
  inProgressChildCount?: number;  // Children in active work
  // Planning-state (embedded from /api/issues via filesystem checks)
  hasPlan?: boolean;
  hasTasks?: boolean;
  planningComplete?: boolean;
  workspacePath?: string;
  taskCounts?: { completed: number; total: number } | null;
  pipelineMembership?: IssuePipelineMembership;
}

export interface GitStatus {
  branch: string;
  uncommittedFiles: number;
  latestCommit: string;
}

export type AgentResolution = 'working' | 'done' | 'needs_input' | 'stuck' | 'completed' | 'unclear' | 'abandoned' | 'api_error';

export interface WorkAgentLifecycle {
  agentId: string;
  hasAgentState: boolean;
  /** The agent has a live pane on its terminal backend (Herdr or tmux). */
  hasLivePane: boolean;
  /** @deprecated Misnamed alias of `hasLivePane`: true for a live pane on either backend (#4105). */
  hasLiveTmuxSession: boolean;
  hasSavedSession: boolean;
  hasWorkspace: boolean;
  isOrphaned: boolean;
  isRunning: boolean;
  isStopped: boolean;
  isCompleted: boolean;
  isCrashed: boolean;
  handedOff?: boolean;
  runtimeState: string;
  agentStatus: string;
  canStartFresh: boolean;
  canResumeSession: boolean;
  canRestartWithContext: boolean;
  canResetSession: boolean;
  requiresSessionResetBeforeFreshStart: boolean;
  recommendedAction: 'start' | 'resume' | 'restart_with_context' | 'reset_session' | 'none';
  reason?: string;
}

export interface Agent {
  id: string;
  issueId?: string;
  runtime: string;
  harness?: 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity' | null;
  model: string;
  status: 'healthy' | 'warning' | 'stuck' | 'stalled' | 'dead' | 'stopped' | 'starting' | 'running' | 'failed' | 'error' | 'unknown';
  error?: string;
  pid?: number;
  startedAt: string;
  lastActivity?: string;
  /** `GET /api/agents`: the agent has a live pane on its terminal backend (Herdr or tmux). */
  hasLivePane?: boolean;
  /**
   * @deprecated Misnamed: true for a live pane on either backend, not only a
   * tmux session. Sent as an alias of `hasLivePane` (#4105); read `hasLivePane`.
   */
  hasLiveTmuxSession?: boolean;
  stoppedByUser?: boolean;
  paused?: boolean;
  pausedReason?: string;
  pausedAt?: string;
  consecutiveFailures: number;
  firstFailureInRunAt?: string;
  lastFailureAt?: string;
  lastFailureReason?: string;
  lastFailureNextRetryAt?: string;
  killCount: number;
  workspace?: string;
  workspaceLocation?: 'local' | 'remote';
  costSoFar?: number;
  git?: GitStatus;
  type?: 'agent';
  /**
   * PAN-1048 role primitive. Replaces the legacy agentPhase string.
   * 'plan' | 'work' | 'review' | 'test' | 'ship' | 'flywheel' | 'knowledge'.
   */
  role?: 'plan' | 'work' | 'review' | 'test' | 'ship' | 'flywheel' | 'strike' | 'sequencer' | 'knowledge' | 'worker';
  /**
   * @deprecated PAN-1048 — server stopped emitting this; kept on the type
   * temporarily so older test fixtures still compile while their references
   * are removed. New code MUST consume `role` plus `lifecycle.hasLivePane`
   * instead of branching on this field.
   */
  agentPhase?: 'planning' | 'implementation' | 'exploration' | string;
  hasPendingQuestion?: boolean;
  pendingQuestionCount?: number;
  pendingQuestionPrompt?: string;
  pendingQuestionReason?: string;
  // PAN-1520 — unified pending-input surfaces. `pendingInputKinds` lists every
  // active blocking surface (askUserQuestion, permissionRequest, exitPlanMode,
  // enterPlanMode, sessionResume). `pendingInputCount` is the count.
  pendingInputCount?: number;
  pendingInputKinds?: ReadonlyArray<string>;
  pendingAskUserQuestion?: {
    toolUseId: string;
    askedAt: string;
    questions: ReadonlyArray<{
      question: string;
      context?: string;
      header?: string;
      multiSelect?: boolean;
      options: ReadonlyArray<{ label: string; description?: string }>;
    }>;
  };
  // PAN-1520 (FR-1) — pending ExitPlanMode plan payload for the approval modal.
  pendingProposedPlan?: {
    toolUseId: string;
    askedAt: string;
    plan: string;
  };
  /** PAN-4849 — open Deft `external` escalations: a quiet indicator, never pending input. */
  deftExternalEscalations?: number;
  resolution?: AgentResolution;  // Lifecycle completion signal (PAN-309)
  resolutionCount?: number;      // How many times this resolution was set
  runtimeState?: string;         // 'completed' when agent finished normally (not session lost)
  hasSession?: boolean;          // Whether a resumable Claude session exists
  lifecycle?: WorkAgentLifecycle;
  resourceStats?: AgentResourceStats | null;
}

export interface AgentResourceStats {
  id: string;
  /** PAN-5843: the agent key cost is tracked by; shown as the row's name instead of the pane id. */
  agentId?: string;
  issueId: string;
  role: string;
  model: string;
  status: string;
  statusChip: { state: 'working' | 'idle'; idleMinutes: number | null; fanOut: boolean };
  rootPid: number | null;
  processCount: number;
  cpuPercent: number;
  memoryBytes: number;
  burnUsdPerHour: number;
  hypotheticalUsdPerHour?: number;
  totalUsd: number;
}

// Overdeck's canonical states (richer than most trackers)
export type CanonicalState =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'canceled';

// For backward compatibility
export type IssueStatus = CanonicalState;

export const STATUS_ORDER: CanonicalState[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done'
];

// Map tracker state names to canonical states
export const STATUS_LABELS: Record<string, CanonicalState> = {
  // Backlog states
  'Backlog': 'backlog',
  'Triage': 'backlog',
  'Unknown': 'backlog',

  // Todo states
  'Todo': 'todo',
  'To Do': 'todo',
  'Ready': 'todo',
  'Unstarted': 'todo',

  // In Progress states
  'In Progress': 'in_progress',
  'In Planning': 'in_progress',
  'Planning': 'in_progress',
  'Started': 'in_progress',
  'Active': 'in_progress',

  // In Review states
  'In Review': 'in_review',
  'Review': 'in_review',
  'QA': 'in_review',
  'Testing': 'in_review',

  // Done states
  'Done': 'done',
  'Completed': 'done',
  'Closed': 'done',

  // Canceled states (separate from done)
  'Canceled': 'canceled',
  'Cancelled': 'canceled',
  'Duplicate': 'canceled',
  'Won\'t Do': 'canceled',
  'Wontfix': 'canceled',
};

// State type categories (from Linear)
export type StateType = 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled';

export const STATE_TYPE_MAP: Record<CanonicalState, StateType> = {
  backlog: 'backlog',
  todo: 'unstarted',
  in_progress: 'started',
  in_review: 'started',
  done: 'completed',
  canceled: 'canceled',
};

// Reverse map: Linear stateType → canonical state (fallback for custom status names)
export const STATE_TYPE_TO_CANONICAL: Record<string, CanonicalState> = {
  backlog: 'backlog',
  unstarted: 'todo',
  started: 'in_progress',
  completed: 'done',
  canceled: 'canceled',
  cancelled: 'canceled',
};

// Overdeck's virtual state tracking
export interface OverdeckIssueState {
  issueId: string;
  overdeckState: CanonicalState;  // Our canonical state
  trackerState: string;              // What's in the tracker
  lastSyncedAt: string;
  syncStatus: 'synced' | 'pending' | 'conflict';
  fallbacksUsed: string[];           // e.g., ["label:planning"]
}

// Resource monitoring types (PAN-295)
export interface ContainerStats {
  id: string;
  name: string;
  cpuPercent: number;
  memoryUsage: number;    // bytes
  memoryLimit: number;    // bytes
  memoryPercent: number;
  networkIn: number;      // bytes
  networkOut: number;     // bytes
  status: 'running' | 'stopped' | 'paused' | 'unhealthy' | 'restarting';
  memLimitBytes?: number | null;
  memPercentOfLimit?: number;
  oomKills24h?: number;
  composeFile?: string;
}

export interface ContainerHistory {
  timestamps: number[];   // unix ms
  cpuPercent: number[];
  memoryPercent: number[];
}

export type ResourceGroupBy = 'issue' | 'type' | 'status';

export interface HostVitalsSnapshot {
  stale: boolean;
  cpu: {
    percent: number | null;
    load: [number | null, number | null, number | null];
    spark: number[];
  };
  mem: {
    /** PAN-7076: null when the host gave no usable reading. */
    usedBytes: number | null;
    availableBytes: number | null;
    swapUsedBytes: number;
    swapTotalBytes: number;
  };
  disk: {
    usedBytes: number;
    freeBytes: number;
    reclaimableBytes: number;
  };
  docker: {
    containers: number;
    running: number;
    stacks: number;
    networks: number;
    networkPool: { used: number; total: number };
    stale: boolean;
  };
  agents: {
    live: number;
    working: number;
    blocked: number;
    idle: number;
    finished: number;
    burnUsdPerHour: number;
    hypotheticalUsdPerHour: number;
    totalUsd: number;
  };
}

export interface SpawnGateSnapshot {
  state: 'OPEN' | 'SOFT' | 'BLOCKED';
  reason: string;
  pressure: number;
  stale?: boolean;
  warnings: Array<{
    severity?: 'warning' | 'critical';
    code?: string;
    message: string;
  }>;
}

export interface ResourceStack {
  id: string;
  issueId: string | null;
  issueTitle: string;
  composeProject: string;
  serviceCount: number;
  services: ContainerStats[];
  aggregates: {
    cpuPercent: number;
    memoryBytes: number;
    diskBytes: number;
  };
  /** The issue's derived state (PAN-3917 FR-6); `null` for a stack with no issue. */
  state: DerivedIssueStateName | null;
  idleMinutes?: number;
  uatUrl?: string;
}

export interface CapacityForecastSnapshot {
  stacks: Array<{
    stackId: string;
    issueId: string | null;
    composeProject: string;
    predictedRamBytes: number;
    predictedLoad: number;
    approximate: true;
    source: 'last-run-peak' | 'fleet-median';
  }>;
  headroom: {
    freeRamBytes: number;
    loadHeadroom: number;
  };
}

/** PAN-5847: the metrics `GET /api/resources/history/:range` returns a series for. */
export type ResourceHistoryMetric = 'cpu' | 'mem' | 'swap' | 'disk' | 'agents' | 'containers' | 'cpuPsi' | 'cost' | 'memAvailable' | 'swapUsed';
export type ResourceHistoryRange = '1h' | '24h' | '7d';

export interface ResourceHistoryPoint {
  /** Slot start, ISO, UTC. */
  ts: string;
  /** Mean of the samples in the slot. */
  value: number;
  /** PAN-5847: largest sample in the slot; older servers omit it. */
  max?: number;
  /** PAN-7055: smallest sample in the slot; only on `memAvailable` points. */
  min?: number;
}

/** PAN-5847: the structured owner of an annotation, resolved on the server. */
export interface ResourceHistoryAnnotationTarget {
  issueId: string | null;
  agentId: string | null;
  conversationName: string | null;
  processLabel: string | null;
  pids: number[];
}

export interface ResourceHistoryAnnotation {
  ts: string;
  label: string;
  targetKind: string;
  targetId: string;
  /** PAN-5847: older servers omit it. */
  target?: ResourceHistoryAnnotationTarget;
}

/**
 * The wire shape of `GET /api/resources/history/:range`. The PAN-5847 fields
 * are optional so the pre-PAN-5847 shape `{ startedAt, cpu, mem, annotations }`
 * still fits; `normalizeHistory` (history/historyModel.ts) turns either into
 * the strict `NormalizedHistory` the chart reads.
 */
export interface ResourceHistorySnapshot {
  range?: ResourceHistoryRange;
  resolutionMs?: number;
  startedAt: string;
  endsAt?: string;
  bootedAt?: string | null;
  series?: Partial<Record<ResourceHistoryMetric, ResourceHistoryPoint[]>>;
  cpu: ResourceHistoryPoint[];
  mem: ResourceHistoryPoint[];
  annotations: ResourceHistoryAnnotation[];
}

export interface ReclaimCandidate {
  kind: 'stack' | 'venv' | 'docker-prune' | 'exited-container';
  label: string;
  why: string;
  ramBytes: number;
  diskBytes: number;
  action: string;
  issueId?: string;
}

export interface ResourcesSnapshot {
  containers: ContainerStats[];
  agents: Agent[];
  updatedAt: string;
  hostVitals?: HostVitalsSnapshot;
  spawnGate?: SpawnGateSnapshot;
  forecast?: CapacityForecastSnapshot;
  reclaimCandidates?: ReclaimCandidate[];
  reclaimTotals?: { ramBytes: number; diskBytes: number };
  reclaimThresholdBytes?: number;
  /** PAN-5846: the disk breakdown; null while the collector warms up and in a peer dashboard. */
  diskBreakdown?: DiskBreakdownSnapshot | null;
  stale?: boolean;
  stacks?: ResourceStack[];
  coreServices?: CoreServiceResource[];
  hostProcesses?: HostProcessResource[];
  /** PAN-5840: Fly machines this host started; null when it started none. */
  paid?: PaidResourcesSnapshot | null;
  /** PAN-5840: issue rows and the Conversations / Finished / no-agent pane groups. */
  held?: HeldResources;
}

// PAN-5840: copies of the server's paid-resources.ts and held-by-issue.ts shapes.
export type PaidOwner =
  | { kind: 'issue'; id: string }
  | { kind: 'linked-machine'; id: string };

export interface PaidMachine {
  provider: 'fly-machine';
  id: string;
  name: string;
  appName: string;
  /** Fly's own state: 'started', 'stopped', 'suspended', 'created', … */
  state: string;
  /** e.g. 'shared-cpu-2x'; null when Fly sent no guest. */
  size: string | null;
  memoryMb: number | null;
  region: string;
  createdAt: string | null;
  owner: PaidOwner;
  remoteAgentLive: boolean;
  ownerHasLiveAgent: boolean;
  usdPerHour: number | null;
  usdMonthToDate: number | null;
}

export interface PaidResourcesSnapshot {
  machines: PaidMachine[];
  /** Where prices came from; null while prices are not measured (PAN-5841). */
  priceSource: string | null;
  error: string | null;
  refreshedAt: string | null;
  remoteAgents: Array<{ agentId: string; issueId: string; model: string; status: 'starting' | 'running'; flyMachineId: string | null }>;
}

export interface HeldAgent {
  paneId: string;
  agentId: string;
  issueId: string | null;
  role: string;
  state: BackendPaneStateName;
  model: string;
  harness: string;
  workspace: string | null;
  lastActivity: string | null;
  memoryBytes: number | null;
  conversation: { id: number; name: string; title: string | null } | null;
}

export interface HeldIssue {
  issueId: string;
  title: string | null;
  liveAgents: HeldAgent[];
  finishedCount: number;
  finishedMemoryBytes: number;
  paneCount: number;
  stack: { composeProject: string; running: number; total: number } | null;
  flyMachine: { id: string; region: string; state: string; usdPerHour: number | null } | null;
  workspacePath: string | null;
  remoteAgents: Array<{ agentId: string; model: string; status: 'starting' | 'running' }>;
  memoryBytes: number;
  usdPerHour: number | null;
}

export interface UnmanagedPane {
  paneId: string;
  terminalId: TerminalHandle | null;
  cwd: string | null;
  state: BackendPaneStateName;
  issueId: string | null;
}

export interface HeldResources {
  issues: HeldIssue[];
  conversations: HeldAgent[];
  finished: HeldAgent[];
  unmanagedPanes: UnmanagedPane[];
  liveAgentCount: number;
}

export interface CoreServiceResource {
  id: 'dashboard' | 'deacon' | 'support-fleet';
  label: string;
  status: string;
  cpuPercent: number;
  memoryBytes: number;
  memberCount: number;
  eventLoopP99Ms?: number;
  lastTickAgeSeconds?: number | null;
  members?: string[];
}

export interface HostProcessResource {
  id: string;
  family: string;
  label: string;
  owner: { label: string; agentId?: string; issueId?: string };
  pidCount: number;
  cpuPercent: number;
  memoryBytes: number;
  peakCpuPercent: number;
  peakMemoryBytes: number;
  note?: string;
  retainedUntil?: string;
  /** PAN-5847: the row's process ids, so an annotation can match its row by pid. */
  pids?: number[];
}

export interface StartAgentGuardrailWarning {
  severity?: 'warning' | 'critical';
  code?: string;
  /** PAN-7076: the start went ahead without asking; show the message. */
  informational?: true;
  message: string;
}

export interface StartAgentResponse {
  success?: boolean;
  blocked?: boolean;
  skipped?: boolean;
  requiresAcknowledgement?: boolean;
  error?: string;
  code?: string;
  hint?: string;
  /** The start was accepted; the agent begins when the containers of its workspace are ready. */
  startingContainers?: boolean;
  guardrails?: {
    warnings?: StartAgentGuardrailWarning[];
  };
}

// State transition result
export interface StateTransitionResult {
  success: boolean;
  overdeckState: CanonicalState;
  trackerState: string;
  fallbacksUsed: string[];
  warnings: string[];
}

// ─── Derived read model (PAN-3917 FR-6, FR-12) ───────────────────────────────
// Defined once in packages/contracts. Nothing here is stored — the server
// computes both from the tracker, the PR, checks, git and the terminal backend
// on every read. The aliases keep the frontend's call-site spelling.

export type {
  BackendPane,
  DerivedIssueState,
  DerivedTicket,
  IssueAttention,
  IssueState as DerivedIssueStateName,
  AgentRole as BackendPaneRole,
  AgentState as BackendPaneState,
} from '@overdeck/contracts';
