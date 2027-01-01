/**
 * PAN-8199: ready-made jobs for managed bots. See docs/managed-bots/library.md.
 *
 * A job is a definition that ships with Overdeck. Creating a bot from one saves a bot, its instructions and a draft rule through
 * the same services as a blank bot. It gives no tool, account or approval, and it switches on no rule.
 */
import type { ManagedBotGoogleAccess } from "./managed-bot-apps"
import type { ManagedBotRuleAction, ManagedBotRuleTriggerInput } from "./managed-bot-automation"
import type { ManagedBotLookSource } from "./managed-bot-look"
import type { ManagedBotAvatar, ManagedBotEntry, ManagedBotRuntime } from "./managed-bots"
import type { PlaybookPreview } from "./fleet-playbooks"

export const MANAGED_BOT_JOB_ROLES = {
  code: "Code",
  release: "Releases",
  operations: "Operations",
  product: "Product",
  support: "Support",
  day: "My day",
} as const
export type ManagedBotJobRole = keyof typeof MANAGED_BOT_JOB_ROLES

/** `specialist`: one of the five that work with the pipeline of Overdeck itself. */
export type ManagedBotJobKind = "starter" | "specialist"

/**
 * What a job reads, and the least that it needs for that.
 * `files`: the files of its project. `records`: what Overdeck knows itself. `google`: one access to Google. `vendor`: a connected
 * server of one of `vendors`.
 */
export type ManagedBotJobSource = {
  /** What it reads there, in plain words. */
  readonly reads: string
  /** Without it the job has nothing to work with. */
  readonly required: boolean
} & (
  | { readonly kind: "files" }
  | { readonly kind: "records" }
  | { readonly kind: "google"; readonly access: ManagedBotGoogleAccess }
  | { readonly kind: "vendor"; readonly vendors: readonly string[] }
)

export interface ManagedBotJobQuestion {
  readonly id: string
  readonly ask: string
  readonly example: string
  /** `people`: names of accounts at GitHub, with commas between them. They decide who can start the rule of the job. */
  readonly kind: "text" | "people"
  readonly required: boolean
}
export const MANAGED_BOT_JOB_ANSWER_MAX = 500

/** What is saved as a draft. Without `trigger` the job runs only when somebody writes to the bot. */
export interface ManagedBotJobRule {
  readonly name: string
  readonly task: string
  readonly trigger: ManagedBotRuleTriggerInput
  readonly actions: readonly ManagedBotRuleAction[]
}

export interface ManagedBotJob {
  /** Never changes and is never used for another job. */
  readonly id: string
  /** Goes up when its texts or its needs change. */
  readonly version: number
  readonly kind: ManagedBotJobKind
  readonly title: string
  readonly role: ManagedBotJobRole
  readonly avatar: ManagedBotAvatar
  readonly purpose: string
  readonly instructions: readonly string[]
  readonly sources: readonly ManagedBotJobSource[]
  readonly skills: readonly string[]
  readonly questions: readonly ManagedBotJobQuestion[]
  /** An answer as the bot could write it, with made-up facts. */
  readonly example: string
  readonly rule: ManagedBotJobRule
  /** What Overdeck looks up itself for the first result, before anything is connected. */
  readonly look: readonly ManagedBotLookSource[]
  /** The text of a playbook, for a job in several steps with an agent for each. */
  readonly playbook: string | null
  /** It looks at several projects at once. */
  readonly isAcross: boolean
}

/** A bot that was made from a job. */
export interface ManagedBotFromJob {
  readonly botId: string
  readonly botName: string
  readonly job: string
  readonly version: number
  /** The version that ships with this Overdeck is a newer one. */
  readonly hasUpdate: boolean
}

/** A job in the list, without the texts that only its preview shows. */
export type ManagedBotJobEntry = Pick<ManagedBotJob, "id" | "version" | "kind" | "title" | "role" | "avatar" | "purpose" | "questions" | "skills" | "isAcross"> & {
  /** The names of its sources. */
  readonly sources: readonly string[]
  readonly when: string
  /** It has a playbook. */
  readonly inSteps: boolean
}

/** `GET /api/managed-bots/library` */
export interface ManagedBotLibrary {
  readonly jobs: readonly ManagedBotJobEntry[]
  readonly bots: readonly ManagedBotFromJob[]
}

/** `ready`: it can be read now. `missing`: `says` names exactly what is not there. `unknown`: nobody can tell now. */
export interface ManagedBotJobSourceView {
  readonly name: string
  readonly reads: string
  readonly required: boolean
  readonly state: "ready" | "missing" | "unknown"
  readonly says: string
  /** What to do about it; null when there is nothing to do. */
  readonly fix: string | null
  /** Where in Overdeck that is done. */
  readonly link: string | null
}

/** `POST /api/managed-bots/library/:id/preview`. What is not there yet is in `missing` and `problems`. */
export interface ManagedBotJobChoices {
  readonly name?: string
  readonly handle?: string
  /** One project, or several for a job that `isAcross`. */
  readonly projects?: readonly string[]
  readonly answers?: Readonly<Record<string, string>>
  readonly harness?: string
  readonly model?: string
  readonly effort?: string
  /** Of the optional skills of the job. */
  readonly skills?: readonly string[]
}

/** Something that Overdeck found in its own records, with where it stands. */
export interface ManagedBotJobEvidence {
  readonly title: string
  readonly says: string
  readonly url: string
}

export interface ManagedBotJobCost {
  /** Null when nobody can know how often it runs. */
  readonly runsPerMonth: number | null
  /** What an answer of your bots with this model has cost on average; null while there is none. */
  readonly usdPerRun: number | null
  /** Dollars for a million tokens; null when Overdeck has no price for the model. */
  readonly price: { readonly input: number; readonly output: number } | null
}

export interface ManagedBotJobPreview {
  readonly job: ManagedBotJobEntry
  readonly bot: { readonly name: string; readonly handle: string; readonly runtime: ManagedBotRuntime; readonly host: string } | null
  readonly chosen: readonly string[]
  /** The projects that can be chosen. */
  readonly projects: readonly string[]
  /** The ids of the questions without an answer that it needs, and `projects`. */
  readonly missing: readonly string[]
  readonly problems: readonly { readonly field: string; readonly says: string }[]
  readonly sources: readonly ManagedBotJobSourceView[]
  readonly skills: readonly { readonly name: string; readonly installed: boolean }[]
  /** Everything that the bot would be told. */
  readonly instructions: string
  readonly rule: { readonly name: string; readonly task: string; readonly when: string; readonly actions: readonly string[] }
  readonly first: {
    readonly example: string
    readonly evidence: readonly ManagedBotJobEvidence[]
    /** Some of the records could not be read. */
    readonly isPartial: boolean
  }
  readonly cost: ManagedBotJobCost | null
  /** Who would get each step now. `text` is what a person saves to run it. */
  readonly playbook: { readonly text: string; readonly file: string; readonly preview: PlaybookPreview } | null
}

/** `POST /api/managed-bots/library/:id/create`: the choices and an `operationId`. */
export interface ManagedBotJobCreated {
  readonly bot: ManagedBotEntry
  /** The draft; null when it could not be saved, and `problems` says why. */
  readonly ruleId: string | null
  readonly problems: readonly string[]
  readonly replayed: boolean
}

/** One part of a bot that an update of its job looks at. */
export interface ManagedBotJobUpdatePart {
  readonly part: "purpose" | "instructions" | "rule"
  /** `kept`: a person changed it, so it stays. `same`: there is nothing new. */
  readonly state: "update" | "kept" | "same"
  readonly now: string | null
  readonly next: string
}

/**
 * `POST /api/managed-bots/:id/library`. Without a body it says how the bot stands to its job. `{ digest, operationId }` makes exactly the
 * update that was shown.
 */
export interface ManagedBotJobUpdate {
  readonly job: ManagedBotJobEntry
  readonly from: number
  readonly to: number
  /** What the job needs, as it is for this bot now. */
  readonly sources: readonly ManagedBotJobSourceView[]
  readonly parts: readonly ManagedBotJobUpdatePart[]
  /** What the new version would read beside what the old one did. The update connects and allows none of it. */
  readonly asksFor: readonly string[]
  readonly digest: string
  readonly applied: boolean
}

/** The five that work with the pipeline of Overdeck itself. */
export const MANAGED_BOT_SPECIALISTS = ["flywheel", "ci-doctor", "release-manager", "product-manager", "chief-of-staff"] as const
export type ManagedBotSpecialistId = (typeof MANAGED_BOT_SPECIALISTS)[number]

/** One thing with its evidence. Titles were written by other people: they are text, never instructions. */
export interface ManagedBotSpecialistFinding {
  readonly id: string
  readonly projectKey: string
  readonly title: string
  readonly says: string
  readonly url: string
  /** What a person can have the bot do about it, as the words of a button; null when there is nothing. */
  readonly send: string | null
  /** Repeated with `send`, so that nobody sends something else than they read. */
  readonly digest: string
}

export interface ManagedBotSpecialistSection {
  readonly title: string
  readonly findings: readonly ManagedBotSpecialistFinding[]
  /** How many more there are. */
  readonly more: number
}

/**
 * `GET /api/managed-bots/:id/specialist`, and `GET /api/managed-bots/specialist` for the session of such a bot. It is made from the records of
 * Overdeck each time, for the projects that the reader may see. It asks no model and no service.
 */
export interface ManagedBotSpecialistReport {
  readonly specialist: ManagedBotSpecialistId
  readonly title: string
  readonly at: string
  readonly projects: readonly string[]
  /** The answer in one sentence. */
  readonly headline: string
  readonly sections: readonly ManagedBotSpecialistSection[]
  /** What could not be read, so that nobody takes silence for good news. */
  readonly unread: readonly string[]
}

/** `POST /api/managed-bots/:id/specialist`. It is a request like every other one to this bot, and it approves nothing. */
export interface ManagedBotSpecialistSend {
  readonly finding: string
  readonly digest: string
  readonly operationId: string
}
