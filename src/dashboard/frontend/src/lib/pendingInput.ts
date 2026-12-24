/**
 * pendingInput — shared vocabulary for the unified "agent awaiting input"
 * subsystem (PAN-1520). Every blocking surface (AskUserQuestion,
 * PermissionRequest, ExitPlanMode, EnterPlanMode, session-resume) is folded into
 * one `pendingInputKinds: string[]` on agents and conversations. This module is
 * the single source of truth for how those kinds are labelled in the UI, so the
 * indicator / tooltip / notification all read the same text instead of each
 * re-declaring its own map (which had already drifted across AgentCard,
 * ConversationRow, etc.).
 */

export type PendingInputKind =
  | 'askUserQuestion'
  | 'permissionRequest'
  | 'exitPlanMode'
  | 'enterPlanMode'
  | 'sessionResume'
  | 'rateLimit'
  | 'paneChoice'
  /** PAN-5681 — Claude Code's usage-limit menu is up; the session waits for a choice. */
  | 'usageLimit'
  | 'agentTurnEnded'
  | 'paneQuestion'
  /** PAN-4596 — a `--hold` handoff whose kickoff was never sent. */
  | 'heldKickoff'
  /** PAN-4941 — an agent asked the operator for a secret (request_secret). */
  | 'secretRequest'
  /** PAN-4942 — an agent asked the operator to link a machine (link_machine). */
  | 'machineLink'
  /** PAN-4946 — an MCP client is waiting on an OAuth sign-in approval decision. */
  | 'mcpSignIn'
  /** PAN-5686 — a bot asks this machine for access; root compares its code and approves or denies. */
  | 'connectorRequest'
  /** PAN-5093 — free disk on the Overdeck home's filesystem is below the warning threshold. */
  | 'diskLow'
  /** PAN-5093 — free disk is below the critical threshold; writes may fail soon. */
  | 'diskCritical'
  /** PAN-5111 — this machine could not fetch a linked machine's Needs-You. */
  | 'machineUnreachable'
  /** PAN-5108 — the daily background update of a coding-agent CLI failed. */
  | 'harnessUpdateFailed'
  /** PAN-6896 — the user's GitHub App lacks a permission or an event. */
  | 'githubAppIncomplete'
  /** PAN-5091: conversations stopped when the terminal backend restarted; PAN-5342: sessions `pan shutdown` stopped. */
  | 'backendRestart'
  /** PAN-5070 — a bot connector just paired with this machine. */
  | 'connectorConnected'
  /** PAN-6057 — a plan window at or above usage.warn_percent; nothing waits on it. */
  | 'planUsageAlert'
  /** PAN-6517 — a hard budget refused a work launch; an operator resumes it. */
  | 'budgetHold'
  /** PAN-7201 — an agent asked something and carried on. */
  | 'agentQuestion'
  /** PAN-7128 — push_policy is operator and the work waits for the operator's push. */
  | 'awaitingPush';

/** Short label for a single kind (used in tooltips, joined by comma). */
export const PENDING_INPUT_KIND_LABEL: Record<string, string> = {
  askUserQuestion: 'Question waiting',
  permissionRequest: 'Permission pending',
  exitPlanMode: 'Plan approval pending',
  enterPlanMode: 'Plan being drafted',
  sessionResume: 'Session resume waiting',
  rateLimit: 'Rate-limit modal — pick a model',
  paneChoice: 'Choice menu waiting — pick an option',
  usageLimit: 'Blocked on usage limit — pick an option',
  agentTurnEnded: 'Answer the agent',
  paneQuestion: 'Question in terminal — answer the agent',
  heldKickoff: 'Held handoff — kickoff not sent',
  secretRequest: 'Secret requested',
  machineLink: 'Machine link requested',
  mcpSignIn: 'MCP sign-in waiting',
  connectorRequest: 'Bot asks to connect',
  diskLow: 'Disk space low',
  diskCritical: 'Disk space critical',
  machineUnreachable: "Can't reach machine",
  harnessUpdateFailed: 'Coding agent update failed',
  githubAppIncomplete: 'GitHub App is missing permissions',
  backendRestart: 'Stopped by a restart or shutdown',
  connectorConnected: 'Bot connected',
  planUsageAlert: 'Plan near its usage limit',
  budgetHold: 'Budget paused',
  agentQuestion: 'Question',
  awaitingPush: 'Waiting for your push',
};

/** PAN-4371 — replaces "Answer the agent" when Jev read the turn end with confidence. */
export const TURN_END_KIND_LABEL: Record<string, string> = {
  asks_operator: 'Asked you a question',
  reports_complete: 'Reported done',
  reports_blocked: 'Blocked',
};

/**
 * Human tooltip for a set of pending kinds. Falls back to a generic phrase when
 * the kinds array is empty (e.g. an agent flagged via the legacy
 * `hasPendingQuestion` boolean with no kinds populated yet).
 *
 * PAN-4371 — for the `agentTurnEnded` kind, a confident Jev turn-end reading
 * (`turnEnd`) replaces the generic "Answer the agent" label with why the agent
 * actually stopped.
 */
export function describePendingInput(
  kinds: ReadonlyArray<string> | undefined,
  turnEnd?: { kind: string } | null,
): string {
  if (!kinds || kinds.length === 0) return 'Waiting on your input';
  return kinds
    .map((k) => (k === 'agentTurnEnded' && turnEnd && TURN_END_KIND_LABEL[turnEnd.kind]) || PENDING_INPUT_KIND_LABEL[k] || k)
    .join(', ');
}

/**
 * The single "is this agent waiting on the operator?" predicate. PAN-1520.
 *
 * The server's `hasPendingQuestion` is the SUPERSET signal — it's true whenever
 * any blocking surface is detected (AskUserQuestion, plan-mode, pane-detected
 * wait, runtime waiting-on-human), even when `pendingInputKinds` is empty
 * (pane/runtime detections aren't JSONL-derived so they carry no kind). Surfaces
 * that branched on only one of these drifted; everyone should use this.
 */
/**
 * The single "is this agent waiting on the operator?" predicate. PAN-1520.
 *
 * The server's `hasPendingQuestion` is the SUPERSET signal — it's true whenever
 * any blocking surface is detected (AskUserQuestion, plan-mode, pane-detected
 * wait, runtime waiting-on-human), even when `pendingInputKinds` is empty
 * (pane/runtime detections aren't JSONL-derived so they carry no kind). Surfaces
 * that branched on only one of these drifted; everyone should use this.
 */
export function isAwaitingInput(
  agent: { id?: string; hasPendingQuestion?: boolean; pendingInputCount?: number } | null | undefined,
  /**
   * PAN-1520 (FR-6) — agent ids with a pending channel permission request
   * (from `selectPendingPermissionAgentIds`). Permission requests live in a
   * separate store slice from the enrichment-owned agent snapshot, so
   * card-level surfaces must pass this set for a permission-only agent to
   * light the indicator. Optional so payload-based callers keep working.
   */
  pendingPermissionAgentIds?: ReadonlySet<string>,
): boolean {
  if (!agent) return false;
  if (agent.hasPendingQuestion === true || (agent.pendingInputCount ?? 0) > 0) return true;
  return typeof agent.id === 'string' && pendingPermissionAgentIds?.has(agent.id) === true;
}
