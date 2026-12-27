// Backend pane (PAN-3917 FR-5, FR-12).
//
// One live agent pane as the terminal backend reports it, folded into the
// dashboard read model. This replaces every persisted agent mirror: the
// inventory is read live from Herdr or tmux and matched to issues by the
// pane's metadata tokens.

import { Schema } from "effect"

declare const terminalHandleBrand: unique symbol

/**
 * The terminal backend's own id for a terminal: `term_…` on Herdr, the session
 * name on tmux. Opaque on purpose (PAN-7454): a handle is never a session name,
 * so using one where an agent name belongs does not compile. On the wire it is
 * a plain string.
 */
export interface TerminalHandle {
  readonly [terminalHandleBrand]: "TerminalHandle"
}
export const TerminalHandle = Schema.String as unknown as Schema.Codec<TerminalHandle, string>

/** Marks a backend's terminal id as a handle, at the place where it enters a pane. */
export const terminalHandle = (value: string): TerminalHandle => value as unknown as TerminalHandle

/** True for a name of the form of a Herdr handle, which no agent carries. */
export const isTerminalHandle = (value: string): boolean => /^term_[0-9a-f]+$/.test(value)

export const BackendPane = Schema.Struct({
  /** Stable pane identity: the backend-native pane handle. */
  id: Schema.String,
  /** Overdeck agent id: Herdr `agentId` token or live agent name; tmux session name (PAN-3920). */
  agentId: Schema.optional(Schema.String),
  /** Issue the pane belongs to; absent for operator conversations. */
  issue: Schema.optional(Schema.String),
  /** Pane role token; absent on a pane Overdeck never stamped (a restored shell, a workspace root shell). */
  role: Schema.optional(Schema.Literals(["work", "worker", "review", "test", "uat", "strike", "plan", "conversation"])),
  harness: Schema.String,
  model: Schema.String,
  state: Schema.Literals(["idle", "working", "blocked", "done", "exited", "unknown"]),
  /** Epoch millis the pane entered `state`; drives the `stuck` attention. */
  stateSince: Schema.optional(Schema.Number),
  /**
   * The backend's handle, never a session name: `/ws/terminal`, stop, costs and
   * transcripts all take the agent name (`agentId`). It changes at every relaunch.
   */
  terminalId: Schema.optional(TerminalHandle),
  /** Working directory of the pane (the issue workspace path). */
  workspace: Schema.optional(Schema.String),
})
export type BackendPane = typeof BackendPane.Type

/**
 * An Overdeck agent pane: one that answers for an agent id (PAN-4320). A
 * Herdr shell Overdeck never stamped — a restored pane, a workspace's root
 * shell — has none and is not an agent (PAN-5842).
 */
export function isAgentPane(pane: Pick<BackendPane, "agentId">): boolean {
  return Boolean(pane.agentId)
}

/**
 * The agent id a pane answers for (PAN-4320). On Herdr `id` (`w1:p1`) and
 * `terminalId` (`term_…`) are backend handles, never agent ids, so the
 * `agentId` token decides; tmux panes carry `agentId` = session name.
 */
export function paneAgentKey(pane: BackendPane): string {
  // The one place a handle may stand in for a key: a pane without an agent id
  // still needs a unique one.
  return pane.agentId ?? (pane.terminalId as unknown as string | undefined) ?? pane.id
}

/**
 * Panes by agent key. When two panes answer for one agent (a restarted Herdr
 * agent beside its exited pane), a non-exited pane wins, never the reverse.
 */
export function indexPanesByAgentKey(panes: Iterable<BackendPane>): Map<string, BackendPane> {
  const byKey = new Map<string, BackendPane>()
  for (const pane of panes) {
    const key = paneAgentKey(pane)
    const prior = byKey.get(key)
    if (!prior || (prior.state === "exited" && pane.state !== "exited")) byKey.set(key, pane)
  }
  return byKey
}

/**
 * Session presence a pane's own state implies (PAN-5011). Herdr `done` is a
 * finished turn with the harness pane still alive, never an exit, so it maps
 * to `idle`, not `ended`; only `exited` (no pane left) ends a session.
 */
export function presenceForPaneState(state: BackendPane["state"]): "active" | "idle" | "ended" {
  switch (state) {
    case "working":
    case "blocked":
      return "active"
    case "exited":
      return "ended"
    default:
      return "idle"
  }
}

/**
 * PAN-5013: the one rule for reading a pane state as a live agent. Only
 * `exited` is dead. Herdr's `done` is a finished turn with the harness still
 * at its prompt, so it is live and idle, never stopped; `unknown` is not
 * evidence of death either. It reads the presence table above, so liveness and
 * session presence cannot disagree. A caller that must CONFIRM the harness is
 * still running, rather than read the backend's state, asks `isAlive` in
 * `src/lib/agents/liveness.ts`.
 */
export function isPaneStateLive(state: BackendPane["state"]): boolean {
  return presenceForPaneState(state) !== "ended"
}

/** Pane roles that run the review pipeline for an issue (PAN-5934). */
export const REVIEWER_PANE_ROLES: readonly NonNullable<BackendPane["role"]>[] = ["review", "test", "uat"]

/**
 * PAN-5934: a review, test or UAT pane that is actually running (`working` or
 * `blocked`). A finished reviewer stays `done` until the pipeline reaps it, so
 * plain liveness (`isPaneStateLive`) is not "review running". `deriveState`
 * keeps its own live-pane rule for lane membership.
 */
export function isActiveReviewerPane(pane: Pick<BackendPane, "role" | "state">): boolean {
  return pane.role !== undefined && REVIEWER_PANE_ROLES.includes(pane.role) && presenceForPaneState(pane.state) === "active"
}
