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

export { describePendingInput, PENDING_INPUT_KIND_LABEL, TURN_END_KIND_LABEL, type PendingInputKind } from '@overdeck/contracts';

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
