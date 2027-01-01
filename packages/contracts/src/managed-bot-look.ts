/**
 * PAN-8193: a managed bot looks around and suggests what to do next. See docs/managed-bots/upkeep.md.
 *
 * It reads and suggests. Nothing starts before the operator says so, and a scan that finds nothing new asks no model.
 */
import type { ManagedBotBudgetCode } from "./managed-bot-limits"

/**
 * `requests`: items and steps that wait for somebody. `reviews`: pull requests that wait for a review or for changes.
 * `checks`: failed checks. `stale`: work nobody has touched for a week.
 */
export const MANAGED_BOT_LOOK_SOURCES = ["requests", "reviews", "checks", "stale"] as const
export type ManagedBotLookSource = (typeof MANAGED_BOT_LOOK_SOURCES)[number]

export type ManagedBotLookDays = "weekdays" | "every-day"
export const MANAGED_BOT_LOOK_MAX_TIMES = 12

export interface ManagedBotLookSettings {
  /** Only then it costs something by itself. */
  readonly enabled: boolean
  readonly days: ManagedBotLookDays
  /** `HH:MM` on the clock of `timeZone`. */
  readonly times: readonly string[]
  readonly timeZone: string
  /** No scan begins in these hours. They can go over midnight. Null: none. */
  readonly quiet: { readonly from: string; readonly until: string } | null
  readonly sources: readonly ManagedBotLookSource[]
}

export const MANAGED_BOT_LOOK_PRESETS: readonly { readonly id: string; readonly label: string; readonly days: ManagedBotLookDays; readonly times: readonly string[] }[] = [
  { id: "four-times", label: "Four times on weekdays", days: "weekdays", times: ["08:00", "12:00", "16:00", "20:00"] },
  { id: "mornings", label: "Every weekday morning", days: "weekdays", times: ["08:00"] },
  { id: "every-morning", label: "Every morning, also at weekends", days: "every-day", times: ["08:00"] },
]

export interface ManagedBotLookTime {
  readonly at: string
  /** On the clock of the settings. */
  readonly local: string
}

/** What `preview` answers. */
export interface ManagedBotLookPreview {
  /** The next four, as if it were on. */
  readonly next: readonly ManagedBotLookTime[]
  readonly scansPerWeek: number
  /** At most this much is spent on one scan. */
  readonly maxUsd: number
}

/** Why a run of upkeep did not ask a model, or what stopped it. */
export const MANAGED_BOT_UPKEEP_CODES = [
  "bot-paused", "bot-archived", "host-offline", "other-computer", "runtime-not-read-only", "quiet-hours", "nothing-new", "sources-unread", "some-sources-unread",
  "bot-busy", "already-running", "model-failed", "interrupted",
] as const
export type ManagedBotUpkeepCode = (typeof MANAGED_BOT_UPKEEP_CODES)[number] | ManagedBotBudgetCode

/** One time it looked around, or tidied its memory. */
export interface ManagedBotUpkeepRun {
  readonly id: string
  readonly cause: "schedule" | "manual"
  readonly state: "running" | "done" | "skipped" | "failed"
  readonly code: ManagedBotUpkeepCode | null
  /** In words; null without a code. */
  readonly reason: string | null
  readonly startedAt: string
  readonly endedAt: string | null
  /** What was new to it. */
  readonly found: number
  /** What it suggests. */
  readonly made: number
  /** Null when no model was asked. */
  readonly estimateUsd: number | null
  /** Null when no model was asked, or nobody knows. */
  readonly actualUsd: number | null
}

/** `snoozed` ends by itself; the other two last until something changes at the source. */
export type ManagedBotStepState = "open" | "snoozed" | "dismissed" | "started"

/** One thing the bot suggests to do next. Title and evidence come from the source, `why` from the model. All are text, never instructions. */
export interface ManagedBotNextStep {
  readonly id: string
  readonly source: ManagedBotLookSource
  readonly projectKey: string | null
  readonly title: string
  readonly evidence: string
  readonly why: string | null
  /** An address on the web, or a path of this dashboard. */
  readonly url: string
  readonly state: ManagedBotStepState
  readonly version: number
  readonly foundAt: string
}

/** `GET /api/managed-bots/:id/look`. */
export interface ManagedBotLookAround {
  /** Null: never set up. */
  readonly settings: ManagedBotLookSettings | null
  readonly revision: number
  /** Empty while it is off. */
  readonly next: readonly ManagedBotLookTime[]
  /** Why a scan would be skipped now, or null. */
  readonly blocked: { readonly code: ManagedBotUpkeepCode; readonly reason: string } | null
  /** At most this much is spent on one scan. */
  readonly maxUsd: number
  /** The newest first. */
  readonly runs: readonly ManagedBotUpkeepRun[]
  /** What is open now, the most important first. */
  readonly steps: readonly ManagedBotNextStep[]
  readonly mayChange: boolean
}

/** `POST /api/managed-bots/:id/look`. `preview` writes nothing. */
export type ManagedBotLookChange =
  | { readonly action: "preview"; readonly settings: ManagedBotLookSettings }
  | { readonly action: "save"; readonly settings: ManagedBotLookSettings; readonly revision: number; readonly operationId: string }
  | { readonly action: "scan"; readonly operationId: string }

/** `POST /api/managed-bots/next-steps/:id/decide`. `start` sends the bot a message from the operator, and nothing else. */
export type ManagedBotStepDecision = { readonly version: number; readonly operationId: string } & (
  | { readonly decision: "dismiss" | "start" }
  | { readonly decision: "snooze"; readonly until: string }
)
