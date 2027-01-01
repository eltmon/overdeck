/**
 * PAN-8193: what a managed bot may spend, and what it has spent. See docs/managed-bots/upkeep.md.
 *
 * Amounts are USD at the prices Overdeck records for each call, also when a subscription pays for it. An amount nobody knows
 * is never shown as 0: it stands apart as the estimate that was set aside for it.
 */
import type { ManagedBotPrincipal } from "./managed-bot-authority"

export interface ManagedBotBudget {
  /** Null: no ceiling. */
  readonly dailyUsd: number | null
  readonly monthlyUsd: number | null
  /** Set aside before each turn. Null only without a ceiling. A turn that needs more takes what is left, and is stopped when nothing is. */
  readonly turnUsd: number | null
  /** Turns and workers at the same time. Null: as many as come. */
  readonly maxRunning: number | null
  /** In which a day and a month begin. */
  readonly timeZone: string
}

export const MANAGED_BOT_BUDGET_MAX_USD = 100_000
export const MANAGED_BOT_MAX_RUNNING_MAX = 50

/** What started the turn that was paid for. */
export const MANAGED_BOT_SPEND_KINDS = ["chat", "item", "rule", "work", "worker", "suggestion", "memory"] as const
export type ManagedBotSpendKind = (typeof MANAGED_BOT_SPEND_KINDS)[number]

/**
 * `budget-reached`: less is left than one turn needs. `budget-busy`: as many turns run as may run at once.
 * `budget-not-enforceable`: there is a ceiling, but Overdeck would not hear in time what this turn costs.
 */
export const MANAGED_BOT_BUDGET_CODES = ["budget-reached", "budget-busy", "budget-not-enforceable"] as const
export type ManagedBotBudgetCode = (typeof MANAGED_BOT_BUDGET_CODES)[number]

export interface ManagedBotBudgetPause {
  readonly code: ManagedBotBudgetCode
  readonly reason: string
  /** When a ceiling resets; null when something else has to change first. */
  readonly until: string | null
}

/** One day or month. */
export interface ManagedBotSpendPeriod {
  readonly from: string
  readonly resetsAt: string
  readonly limitUsd: number | null
  /** What receipts show. */
  readonly settledUsd: number
  /** Set aside for what runs now and is not spent yet. */
  readonly heldUsd: number
  /** Estimates for turns that ended without a receipt or with one without a price. They count until somebody knows better. */
  readonly unknownUsd: number
  readonly unknownTurns: number
  /** Null without a ceiling. */
  readonly leftUsd: number | null
}

/** One turn of a bot, or one worker. */
export interface ManagedBotSpend {
  readonly id: string
  readonly kind: ManagedBotSpendKind
  readonly requester: ManagedBotPrincipal
  readonly source: string
  readonly hostId: string
  readonly jobId: string | null
  readonly model: string
  readonly startedAt: string
  /** Null while it runs. */
  readonly endedAt: string | null
  /** Null: nobody could say. */
  readonly estimateUsd: number | null
  /** Null: no receipt yet, or one without a price. */
  readonly actualUsd: number | null
  /** Why it was stopped, or null. */
  readonly code: string | null
}

export type ManagedBotSpendGroup = "bot" | "job" | "requester" | "host" | "source" | "kind"

export interface ManagedBotSpendShare {
  readonly key: string
  readonly label: string
  readonly turns: number
  readonly settledUsd: number
  readonly unknownTurns: number
}

/** `GET /api/managed-bots/:id/limits`. */
export interface ManagedBotLimits {
  /** Null: nobody has set one. */
  readonly budget: ManagedBotBudget | null
  /** 0 before the first budget. */
  readonly revision: number
  readonly day: ManagedBotSpendPeriod
  readonly month: ManagedBotSpendPeriod
  readonly running: number
  /** Why work that nobody waits for does not start now, or null. */
  readonly pause: ManagedBotBudgetPause | null
  /** What an answer has cost on average; null while nobody knows. */
  readonly usualUsd: number | null
  /** The newest first. */
  readonly recent: readonly ManagedBotSpend[]
  readonly mayChange: boolean
}

/** `GET /api/costs/managed-bots`: this month, in the time zone of each bot. */
export interface ManagedBotCosts {
  readonly settledUsd: number
  readonly unknownTurns: number
  readonly by: Readonly<Record<ManagedBotSpendGroup, readonly ManagedBotSpendShare[]>>
}
