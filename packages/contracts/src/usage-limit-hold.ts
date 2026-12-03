// Usage-limit hold (PAN-5856): the Claude Code sessions stopped at the
// usage-limit menu, and the state of the run that answers that menu and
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
  readonly resetSource: "quota-limits" | "message-text" | "pane-text" | null
  // ISO time the hold first saw this session at the menu.
  readonly since: string
  readonly state: UsageLimitHoldEntryState
  readonly lastError?: string | null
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
