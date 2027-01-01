/**
 * PAN-8199: taking over a bot from another tool, or from another Overdeck. See docs/managed-bots/library.md.
 *
 * What is read is text that somebody else wrote. It is shown in full before anything is saved, nothing in it is run or opened, and it
 * brings no tool, account, project, person or approval. A schedule comes as a draft, and the text of a skill waits for a second look.
 */
import type { ManagedBotRuleSchedule } from "./managed-bot-automation"
import type { ManagedBotAvatar, ManagedBotEntry } from "./managed-bots"

export const MANAGED_BOT_IMPORT_SOURCES = {
  overdeck: "Overdeck export",
  openclaw: "OpenClaw",
  hermes: "Hermes",
  openbot: "OpenBot",
} as const
export type ManagedBotImportSource = keyof typeof MANAGED_BOT_IMPORT_SOURCES

export const MANAGED_BOT_PORTABLE_FORMAT = "overdeck-bot"
export const MANAGED_BOT_PORTABLE_VERSION = 1
/** The name of an export in a folder or an archive. */
export const MANAGED_BOT_PORTABLE_FILE = "overdeck-bot.json"

/** What a bot can take along. `GET /api/managed-bots/:id/export` makes it, and an import reads it. */
export interface ManagedBotPortable {
  readonly format: typeof MANAGED_BOT_PORTABLE_FORMAT
  readonly version: typeof MANAGED_BOT_PORTABLE_VERSION
  /** Tells a later export of the same bot from one of another bot. It names nothing and opens nothing. */
  readonly origin: string
  readonly bot: { readonly name: string; readonly purpose: string; readonly avatar: ManagedBotAvatar }
  readonly instructions: string | null
  readonly notes: readonly string[]
  /** Only the skills that were imported for this bot. */
  readonly skills: readonly { readonly name: string; readonly description: string; readonly text: string }[]
  readonly rules: readonly { readonly name: string; readonly task: string; readonly schedule: ManagedBotRuleSchedule }[]
}

export interface ManagedBotExport {
  readonly file: string
  readonly portable: ManagedBotPortable
  readonly leftOut: readonly ManagedBotImportSkipped[]
}

/** Something that is not taken over, and why. It never repeats a secret. */
export interface ManagedBotImportSkipped {
  readonly what: string
  readonly why: string
}

/**
 * - `new`: the bot does not have it. - `same`: the bot has exactly this. - `changed`: only the source changed since the last import.
 * - `kept`: only the bot was changed here, so nothing happens to it. - `conflict`: both are different. A person chooses.
 */
export type ManagedBotImportState = "new" | "same" | "changed" | "kept" | "conflict"
export type ManagedBotImportKind = "instructions" | "note" | "skill" | "rule"

export interface ManagedBotImportPart {
  readonly key: string
  readonly kind: ManagedBotImportKind
  readonly title: string
  /** The file it comes from. */
  readonly from: string
  /** All that would be saved. Show it as plain text. */
  readonly text: string
  /** What the bot has now; null when it has nothing there. */
  readonly now: string | null
  readonly state: ManagedBotImportState
  /** What a person should know about it. */
  readonly says: string | null
}

/** `path` is on the computer that Overdeck runs on. `text` is the content of an Overdeck export instead. */
export interface ManagedBotImportFrom {
  readonly source: ManagedBotImportSource
  readonly path?: string
  readonly text?: string
  /** For a folder with several bots: the id of one of them. */
  readonly agent?: string
  /** A bot that gets it; null makes a new one. Left out, it is the bot of an earlier import from the same place. */
  readonly into?: string | null
}

/** `POST /api/managed-bots/imports/preview`. Writes nothing. */
export interface ManagedBotImportPreview {
  readonly source: ManagedBotImportSource
  readonly from: string
  /** The bots in the folder, when there are several. */
  readonly agents: readonly { readonly id: string; readonly name: string }[]
  readonly agent: string | null
  readonly bot: { readonly name: string; readonly purpose: string; readonly avatar: ManagedBotAvatar }
  /** The bot that would get it; null for a new one. */
  readonly into: { readonly id: string; readonly name: string } | null
  /** The bot of an earlier import from the same place. */
  readonly earlier: { readonly id: string; readonly name: string } | null
  readonly parts: readonly ManagedBotImportPart[]
  readonly skipped: readonly ManagedBotImportSkipped[]
  /** The projects of this computer. None comes from the import. */
  readonly projects: readonly string[]
  /** Of what was read. */
  readonly fingerprint: string
  /** Of all that is shown here. Repeated with the yes. */
  readonly digest: string
}

/** `POST /api/managed-bots/imports`: saves exactly the parts in `take` of the preview with this digest. */
export type ManagedBotImportAccept = ManagedBotImportFrom & {
  readonly digest: string
  readonly take: readonly string[]
  /** The next three are only for a new bot. */
  readonly name?: string
  readonly handle?: string
  readonly projects?: readonly string[]
  readonly operationId: string
}

export interface ManagedBotImported {
  readonly importId: string
  readonly bot: ManagedBotEntry
  readonly isNew: boolean
  readonly saved: number
  /** Skills that wait for a second look. */
  readonly waitingSkills: readonly string[]
  /** Rules that were saved as drafts. */
  readonly drafts: number
  readonly replayed: boolean
}

/** `interrupted`: Overdeck stopped in the middle of it. Undo it, or import once more. */
export type ManagedBotImportRunState = "done" | "undone" | "interrupted" | "running"

/** The text of an imported skill. The bot can read it only while it is `accepted`. */
export interface ManagedBotImportedSkill {
  readonly name: string
  readonly description: string
  readonly text: string
  readonly state: "waiting" | "accepted"
  /** Repeated with the decision. */
  readonly digest: string
}

/** `GET /api/managed-bots/:id/imports` */
export interface ManagedBotImports {
  readonly imports: readonly { readonly id: string; readonly source: ManagedBotImportSource; readonly from: string; readonly at: string; readonly isNew: boolean; readonly state: ManagedBotImportRunState }[]
  readonly skills: readonly ManagedBotImportedSkill[]
}

/** `POST /api/managed-bots/imports/:id/undo`. */
export interface ManagedBotImportUndone {
  /** What stays, because somebody changed it after the import. */
  readonly kept: readonly string[]
  /** The bot was made by the import, so it is in the archive now. */
  readonly archived: boolean
}

/** `POST /api/managed-bots/:id/imported-skills` */
export interface ManagedBotSkillDecision {
  readonly name: string
  readonly decision: "accept" | "remove"
  readonly digest: string
  readonly operationId: string
}

/** How the profile of a bot names a skill that was imported for it alone. */
export const MANAGED_BOT_IMPORTED_SKILL = "imported/"
