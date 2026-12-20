// Harness CLI auto-update snapshot (PAN-5108): the background updater's state
// and every CLI whose last try (daily or hourly retry) failed. `failures` is
// the subset Needs you shows: a failure the operator can act on, or one that
// blocks a configured model (PAN-6906).
//
// Shared by the server (the harness auto-update service and its
// GET /api/harness-auto-update route) and the frontend (the desktop Needs-you
// card, Settings -> Coding Agents, and the phone line).

export type HarnessAutoUpdateOutcomeKind = "updated" | "current" | "skipped" | "failed"

/** A configured model the installed CLI is too old for (PAN-6906). */
export interface HarnessUpdateBlockedModel {
  readonly model: string
  readonly minimum: string
  readonly installed: string
}

export type HarnessUpdateFailureCause = "temporary" | "operator" | "other"

export interface HarnessAutoUpdateFailure {
  readonly binary: string // e.g. "claude"
  readonly label: string // e.g. "Claude Code"
  readonly error: string // the one line that names the error, at most 300 characters
  readonly cause: HarnessUpdateFailureCause
  readonly blocksModel: HarnessUpdateBlockedModel | null
  readonly command: string // the update plan's display, for a manual update
  readonly failedAt: string // ISO
}

export interface HarnessAutoUpdateSnapshot {
  readonly enabled: boolean | null // null before the first pass
  readonly running: boolean
  readonly lastRunAt: string | null // ISO, end of the last pass
  readonly nextRunAt: string | null // ISO; the next pass of either kind, daily or hourly retry (PAN-6906)
  readonly failures: readonly HarnessAutoUpdateFailure[] // what Needs you shows
  readonly failedUpdates: readonly HarnessAutoUpdateFailure[] // every CLI whose last try failed
}
