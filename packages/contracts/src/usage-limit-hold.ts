// Usage-limit hold (PAN-5856, every harness since PAN-6057): the sessions
// stopped on a plan usage limit, and the state of the run that answers that menu and
// continues them after the limit resets (automatically at the reset time, or
// when the operator presses Resume all).
//
// Shared by the server (services/usage-limit-hold.ts and its
// /api/usage-limit-hold routes) and the frontend (the one Needs-you decision
// and its card).

// Which limit stopped the session: the weekly limit (seven_day*), the 5-hour
// session limit (five_hour), or a limit the headline does not name.
export type UsageLimitWindow = "weekly" | "session" | "other"

// Who continues the session: the hold service at the reset time, or only the
// operator's Resume all.
export type UsageLimitHoldResumeMode = "auto" | "operator"

export type UsageLimitHoldEntryState = "blocked" | "answering" | "message-owed" | "failed"

// How the hold found the limit (PAN-6057): Claude Code's usage-limit menu on
// screen, the newest settled turn in the transcript, or an error line in the
// pane (Kimi Code prints API errors to the terminal only).
export type UsageLimitDetectionKind = "pane-menu" | "transcript" | "pane-text"

// Where the reset time came from (PAN-6057 FR-2): Claude's quotaLimits record,
// the Codex rollout's rate_limits window at 100 %, the plan-usage snapshot,
// the error text, or the pane text.
export type UsageLimitResetSource =
  | "quota-limits"
  | "rollout-rate-limits"
  | "snapshot"
  | "message-text"
  | "pane-text"

// ChatGPT caps that need an admin or credits rather than a wait.
export type UsageLimitVariant = "workspace-cap" | "credits-depleted"

export interface UsageLimitHoldEntry {
  // Agent id, or conversation name.
  readonly id: string
  readonly kind: "agent" | "conversation"
  // Terminal session: agent id, conv-<name>, conv-flywheel.
  readonly session: string
  // "PAN-5836 plan", or the conversation title or name.
  readonly label: string
  readonly issueId: string | null
  // Agents only.
  readonly role: string | null
  readonly resumeMode: UsageLimitHoldResumeMode
  readonly window: UsageLimitWindow
  // "You've hit your weekly limit · resets Dec 6, 8pm (America/New_York)"
  readonly headline: string
  // ISO time the limit resets; null when unknown.
  readonly resetsAt: string | null
  readonly resetsAtText: string | null
  readonly resetSource: UsageLimitResetSource | null
  // ISO time the hold first saw this session at the menu.
  readonly since: string
  readonly state: UsageLimitHoldEntryState
  readonly lastError?: string | null
  // PAN-6057: optional so older producers (and the pane-menu path) stay valid.
  readonly detection?: UsageLimitDetectionKind
  readonly harness?: string | null
  readonly provider?: "claude" | "codex" | null
  // The provider's error text for Copy error, at most 300 characters.
  readonly message?: string | null
  readonly variant?: UsageLimitVariant | null
  // The operator turned auto-continue off for this entry.
  readonly autoContinueCancelled?: boolean
}

export type UsageLimitHoldOutcome =
  | "resumed"
  | "menu-only"
  | "already-clear"
  | "message-owed"
  | "failed"
  | "skipped"

export interface UsageLimitHoldResult {
  readonly id: string
  readonly outcome: UsageLimitHoldOutcome
  readonly reason?: string
}

export interface UsageLimitHoldRun {
  readonly trigger: "reset-time" | "operator"
  readonly state: "running" | "done"
  readonly startedAt: string
  readonly finishedAt: string | null
  // Id of the entry being resumed now.
  readonly current: string | null
  readonly waitingForPressure: boolean
  readonly total: number
  readonly results: readonly UsageLimitHoldResult[]
}

export interface UsageLimitHoldSnapshot {
  readonly entries: readonly UsageLimitHoldEntry[]
  readonly run: UsageLimitHoldRun | null
  // False when OVERDECK_DISABLE_USAGE_LIMIT_AUTO_RESUME=1 or the Deacon is frozen.
  readonly autoResumeEnabled: boolean
}
