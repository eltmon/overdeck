/**
 * PAN-8187: who may ask a managed bot for work, and who may approve what it does.
 *
 * A requester supplies task input. Only the operator, in person, approves a sensitive effect. The two
 * rights `administer` and `approve` therefore cannot be granted and never travel with a job.
 */
import type { ManagedBotStatus } from "./managed-bots"

/** Each right is decided on its own; none implies another. */
export const MANAGED_BOT_RIGHTS = ["view", "request", "reply", "stop", "administer", "approve"] as const
export type ManagedBotRight = (typeof MANAGED_BOT_RIGHTS)[number]

/**
 * What a grant can give and a job can carry. `view`: the state and the thread of the holder's own jobs.
 * `request`: file a job. `reply`: the bot may answer in the job's thread without a decision each time.
 * `stop`: stop the holder's own jobs.
 */
export const MANAGED_BOT_JOB_RIGHTS = ["view", "request", "reply", "stop"] as const
export type ManagedBotJobRight = (typeof MANAGED_BOT_JOB_RIGHTS)[number]

/** Whom the operator can let ask: a teammate, a writer in a chat, a connected bot, a linked computer. */
export const MANAGED_BOT_GRANTEE_KINDS = ["member", "chat", "bot", "machine"] as const
export type ManagedBotGranteeKind = (typeof MANAGED_BOT_GRANTEE_KINDS)[number]

/**
 * `agent` and `token` are known callers that nobody can grant anything. `a2a` is an outside caller of a
 * published bot (PAN-8206): its grant is made with its credential, and never on its own.
 */
export type ManagedBotPrincipalKind = "operator" | "agent" | "token" | "a2a" | ManagedBotGranteeKind

export interface ManagedBotPrincipal {
  readonly kind: ManagedBotPrincipalKind
  /** From the credential or the stored message, never from what the caller says. */
  readonly id: string
  /** Shown to the operator. Decides nothing. */
  readonly label: string
}

export const MANAGED_BOT_REQUEST_MAX = 32_000
/** The longest a grant can last, in hours. Without an expiry it lasts until it is revoked. */
export const MANAGED_BOT_GRANT_MAX_HOURS = 24 * 365

export interface ManagedBotGrant {
  readonly id: string
  readonly botId: string
  readonly principal: ManagedBotPrincipal
  readonly rights: readonly ManagedBotJobRight[]
  /** Null: every project the bot may work in. */
  readonly projects: readonly string[] | null
  readonly createdAt: string
  readonly expiresAt: string | null
  readonly revokedAt: string | null
  /** The grant of a role in Discord that this person had when Overdeck looked last (PAN-8195). It ends with that one. */
  readonly parentId?: string
}

/** For whom and from where a job acts. Written once, when the job is filed. */
export interface ManagedBotActingContext {
  readonly jobId: string
  readonly parentJobId: string | null
  /** Who asked. A job of a job keeps the person at its root. */
  readonly principal: ManagedBotPrincipal
  /** Where the principal's id is valid: this Overdeck, a chat workspace, an organization, a linked computer. */
  readonly installation: string
  /** The door it came through: `dashboard`, `cli`, `team`, `slack`, … */
  readonly source: string
  readonly botId: string
  readonly hostId: string
  readonly projectKey: string | null
  /** The bot's grant counter at admission. */
  readonly grantRevision: number
  readonly rights: readonly ManagedBotJobRight[]
}

/** `stopped`: by a person, or because the access behind it was taken away. */
export type ManagedBotJobStatus = "queued" | "running" | "ended" | "stopped"

export interface ManagedBotJobNote {
  /** `refusal` is a fixed text; it never says what was refused. */
  readonly kind: "reply" | "refusal"
  readonly text: string
  readonly at: string
}

/** What the person who asked sees of a job. */
export interface ManagedBotJobView {
  readonly id: string
  readonly botId: string
  readonly status: ManagedBotJobStatus
  readonly projectKey: string | null
  readonly text: string
  readonly createdAt: string
  readonly thread: readonly ManagedBotJobNote[]
}

/**
 * `refused`: a rule forbids it, and nobody can approve it. `changed`: the target is no longer what the
 * operator would decide about. `unknown`: Overdeck stopped while it ran; it is never run again.
 */
export type ManagedBotEffectStatus = "waiting" | "running" | "done" | "failed" | "unknown" | "denied" | "refused" | "expired" | "revoked" | "changed"

/** One exact step a bot asks for. The operator decides about these fields and no others. */
export interface ManagedBotEffect {
  readonly id: string
  readonly jobId: string
  readonly botId: string
  /** The Overdeck the step runs on. */
  readonly hostId: string
  readonly action: string
  /** What it acts on or where it goes. */
  readonly resource: string
  /** The arguments as canonical JSON. Null once the step is over: they are not kept. */
  readonly args: string | null
  /** The state of the target it was asked for, for example a commit. Null when the target has none. */
  readonly revision: string | null
  readonly status: ManagedBotEffectStatus
  readonly code: string | null
  /** Covers every field above, the expiry and a random number. A decision must repeat it. */
  readonly digest: string
  readonly createdAt: string
  readonly expiresAt: string
}

export type ManagedBotReceiptKind = "request" | "grant" | "authorization" | "effect"

/** One line of the append-only record. It holds ids and fixed words, never a command, an argument or a text. */
export interface ManagedBotReceipt {
  readonly seq: number
  readonly at: string
  readonly botId: string
  readonly jobId: string | null
  readonly effectId: string | null
  readonly kind: ManagedBotReceiptKind
  readonly outcome: string
  /** Why, as a fixed code. */
  readonly code: string | null
  readonly principal: ManagedBotPrincipal
  readonly action: string | null
}

/** One bot in the path from the person who asked to the step, first to last. */
export interface ManagedBotHop {
  readonly jobId: string
  readonly botId: string
  readonly botName: string
}

/** A step that waits for the operator, with everything the decision depends on. */
export interface ManagedBotWaitingEffect {
  readonly effect: ManagedBotEffect
  readonly hostLabel: string
  readonly projectKey: string | null
  readonly principal: ManagedBotPrincipal
  /** The door the request came through. */
  readonly source: string
  readonly chain: readonly ManagedBotHop[]
  /** The chat whose work led to this step, so that it is shown there as well; null for work outside a chat. */
  readonly chatId: string | null
  /** The connected tool it calls (`tool.call`, PAN-8189); null for every other step. */
  readonly tool: { readonly vendor: string; readonly operation: string; readonly account: string } | null
  /** What lets this person ask the first bot; null for the operator's own request. */
  readonly grant: ManagedBotGrant | null
}

/** `GET /api/managed-bots/authority`: the operator's private view. */
export interface ManagedBotAuthorityOverview {
  readonly bots: ReadonlyArray<{ readonly id: string; readonly name: string; readonly status: ManagedBotStatus; readonly projects: readonly string[] }>
  /** Oldest first. */
  readonly waiting: readonly ManagedBotWaitingEffect[]
  /** Grants that count now. */
  readonly grants: readonly ManagedBotGrant[]
  /** Newest first. */
  readonly receipts: readonly ManagedBotReceipt[]
  /** Whether this caller may add a grant. */
  readonly mayAdminister: boolean
}
