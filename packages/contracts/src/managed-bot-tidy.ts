/**
 * PAN-8193: a managed bot tidies its memory. See docs/managed-bots/upkeep.md.
 *
 * It proposes changes of notes, and the operator decides on each one. The instructions of a bot and the private notes of a teammate are never part of it.
 */
import type { ManagedBotUpkeepCode, ManagedBotUpkeepRun } from "./managed-bot-look"

/** `daily` and `weekly`: after 03:00 on the clock of `timeZone`, and only when something is new. */
export const MANAGED_BOT_TIDY_MODES = ["off", "daily", "weekly"] as const
export type ManagedBotTidyMode = (typeof MANAGED_BOT_TIDY_MODES)[number]

export interface ManagedBotTidySettings {
  readonly mode: ManagedBotTidyMode
  readonly timeZone: string
  /** Takes away a note that says word for word the same as another one, without asking. Nothing else is ever done without asking. */
  readonly removeDuplicates: boolean
}

/** What a change comes from. */
export interface ManagedBotTidySource {
  readonly kind: "note" | "message"
  readonly at: string
  /** Null when it is not there any more. */
  readonly text: string | null
}

/** One change of one note. What looks like a credential is hidden in every text. */
export interface ManagedBotTidyChange {
  readonly id: string
  readonly action: "add" | "edit" | "delete"
  /** The facts of this project, which everybody who may ask about it can learn; null: the private notes of the operator. */
  readonly projectKey: string | null
  /** Null for a new note. */
  readonly before: string | null
  /** Null for a note that goes. */
  readonly after: string | null
  readonly why: string
  readonly sources: readonly ManagedBotTidySource[]
  readonly state: "open" | "accepted" | "undone"
  /** It was a duplicate, and the settings allowed it. */
  readonly isAutomatic: boolean
  /** False when the note was changed after that. */
  readonly mayUndo: boolean
  readonly version: number
  readonly at: string
}

/** `GET /api/managed-bots/:id/tidy`. */
export interface ManagedBotTidy {
  /** Null: never set up. */
  readonly settings: ManagedBotTidySettings | null
  readonly revision: number
  /** When it is due; null while it is off. */
  readonly next: string | null
  readonly blocked: { readonly code: ManagedBotUpkeepCode; readonly reason: string } | null
  /** At most this much is spent on one question. There is one for each project, and one for the private notes. */
  readonly maxUsd: number
  readonly runs: readonly ManagedBotUpkeepRun[]
  readonly proposals: readonly ManagedBotTidyChange[]
  /** What was done, the newest first. */
  readonly done: readonly ManagedBotTidyChange[]
}

/** `POST /api/managed-bots/:id/tidy`. */
export type ManagedBotTidyRequest =
  | { readonly action: "save"; readonly settings: ManagedBotTidySettings; readonly revision: number; readonly operationId: string }
  | { readonly action: "run"; readonly operationId: string }

/** `POST /api/managed-bots/tidy-changes/:id/decide`. */
export interface ManagedBotTidyDecision {
  readonly decision: "accept" | "reject" | "undo"
  readonly version: number
  readonly operationId: string
}
