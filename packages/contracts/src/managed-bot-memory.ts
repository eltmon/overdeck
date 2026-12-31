/**
 * PAN-8189: the standing instructions of a managed bot, and what it remembers. See docs/managed-bots/memory.md.
 *
 * Each kind has its own readers:
 * - `instructions`: one text per bot. The operator writes it, and it goes to every session of the bot. So everybody who may
 *   ask the bot can learn what is in it.
 * - `private`: a note of one person. Nobody else reads it here, and the bot is told it only in a chat with that person alone.
 * - `project`: a fact the operator shared with everybody who may ask the bot about that project.
 */
import type { ManagedBotSuggestion } from "./managed-bot-abilities"

export const MANAGED_BOT_NOTE_KINDS = ["instructions", "private", "project"] as const
export type ManagedBotNoteKind = (typeof MANAGED_BOT_NOTE_KINDS)[number]

/** In bytes of UTF-8. */
export const MANAGED_BOT_INSTRUCTIONS_MAX_BYTES = 8_000
/** In bytes of UTF-8. */
export const MANAGED_BOT_NOTE_MAX_BYTES = 2_000
/** Private notes of one person, or facts of one project, at one bot. */
export const MANAGED_BOT_MAX_NOTES = 200

export type ManagedBotNoteAction = "create" | "edit" | "undo" | "delete"

export interface ManagedBotNote {
  readonly id: string
  readonly botId: string
  readonly kind: ManagedBotNoteKind
  /** Only of a `project` note. */
  readonly projectKey: string | null
  /** Null when its file is missing or was changed outside Overdeck. The bot is not told such a note. */
  readonly text: string | null
  /** Goes up by one with every change. A change names the revision it was made for. */
  readonly revision: number
  /** Who wrote this revision. */
  readonly author: string
  readonly updatedAt: string
  readonly mayEdit: boolean
}

/** A deleted note is in no search and no session. Its history stays, so it can be brought back. */
export interface ManagedBotDeletedNote {
  readonly id: string
  readonly kind: ManagedBotNoteKind
  readonly projectKey: string | null
  readonly revision: number
  readonly deletedAt: string
}

export interface ManagedBotNoteRevision {
  readonly revision: number
  readonly action: ManagedBotNoteAction
  readonly author: string
  /** The door it came through: `dashboard`, `team`, …; `suggestion` for a text of the bot that a person accepted. */
  readonly source: string
  /** The revision an undo brought back. */
  readonly fromRevision: number | null
  readonly at: string
  /** Null for a deletion, and for a file that cannot be used. */
  readonly text: string | null
}

/** `GET /api/managed-bots/:id/memory`: what the caller may read. */
export interface ManagedBotMemory {
  readonly notes: readonly ManagedBotNote[]
  /** What the bot asked to be remembered, for the caller to decide. */
  readonly suggestions: readonly ManagedBotSuggestion[]
  readonly deleted: readonly ManagedBotDeletedNote[]
  /** The projects of the bot the caller may use. */
  readonly projects: readonly string[]
  /** What the caller may add. */
  readonly mayAdd: readonly ManagedBotNoteKind[]
}

/** `GET /api/managed-bots/memory/:id`: every revision, newest first. */
export interface ManagedBotNoteHistory {
  readonly note: ManagedBotNote | ManagedBotDeletedNote
  readonly revisions: readonly ManagedBotNoteRevision[]
}

export type ManagedBotNoteChange =
  | { readonly action: "edit"; readonly text: string; readonly revision: number; readonly operationId: string }
  /** `to`: the revision whose text comes back, as a new revision. */
  | { readonly action: "undo"; readonly to: number; readonly revision: number; readonly operationId: string }
  | { readonly action: "delete"; readonly revision: number; readonly operationId: string }

/** `GET /api/managed-bots/:id/context`: exactly what a session of the bot is told at its start. */
export interface ManagedBotContextPreview {
  readonly text: string
  /** Notes that did not fit. The newest ones go first. */
  readonly leftOut: number
}

/** A fact the operator shared through a bot, on the Knowledge page. */
export interface ManagedBotSharedFact {
  readonly id: string
  readonly botId: string
  readonly botName: string
  readonly text: string
}
