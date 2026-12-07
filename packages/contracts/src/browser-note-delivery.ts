/**
 * PAN-6041 (browser P5, PRD §5.2): the notes prepare route's request and answer.
 *
 * `POST /api/browser/tabs/:tabId/notes/prepare` copies a set of notes' screenshots and pasted
 * images into the send target's durable folder and returns the notes with the copied paths, so a
 * delivered message never points at `browser/notes/<tabId>/`, which deleting a note empties.
 */
import { Schema } from "effect"

import { BrowserNote } from "./browser-design"

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

/** The most files one message can carry (`MAX_ATTACHMENT_PATHS_PER_MESSAGE`). */
export const BROWSER_NOTES_MAX_FILES = 64

/** The most note ids one prepare request names. */
export const BROWSER_NOTES_PREPARE_MAX_IDS = 400

export const BrowserNotesPrepareTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("conversation"), name: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("draft"), draftId: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("agent"), agentId: NonEmptyString }),
])
export type BrowserNotesPrepareTarget = typeof BrowserNotesPrepareTarget.Type

export const BrowserNotesPrepareRequest = Schema.Struct({
  noteIds: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(BROWSER_NOTES_PREPARE_MAX_IDS)),
  target: BrowserNotesPrepareTarget,
})
export type BrowserNotesPrepareRequest = typeof BrowserNotesPrepareRequest.Type

export const BrowserNotesPrepared = Schema.Struct({
  /** The found notes in request order, with screenshot and image paths rewritten to the copies. */
  notes: Schema.Array(BrowserNote),
  /** Requested ids that no longer exist on the tab. */
  missingNoteIds: Schema.Array(Schema.String),
  /** Every copied path, in note order, for conversation and draft targets; `[]` for agents. */
  attachmentPaths: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
})
export type BrowserNotesPrepared = typeof BrowserNotesPrepared.Type
