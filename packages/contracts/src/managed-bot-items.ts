/**
 * PAN-8190: what a managed bot has promised to do for somebody. An item needs no issue: it links to an issue, a
 * pull request, workers and chats where there are any, and their state is read from their own records each time.
 * See docs/managed-bots/items.md.
 */
import type { ManagedBotPrincipal } from "./managed-bot-authority"
import type { PrChecksState } from "./derived-issue-state"
import type { PullRequestState } from "./pull-request-links"

/** `needs-you`: a person has to answer, decide or take over. `waiting`: something else has to happen first. */
export const MANAGED_BOT_ITEM_STATES = ["planned", "working", "waiting", "needs-you", "done", "canceled"] as const
export type ManagedBotItemState = (typeof MANAGED_BOT_ITEM_STATES)[number]

export const MANAGED_BOT_ITEM_TITLE_MAX = 160
/** A comment, a reason, or the summary a reporting destination reads. */
export const MANAGED_BOT_ITEM_TEXT_MAX = 2_000
export const MANAGED_BOT_ITEM_REF_MAX = 500
/** Workers, evidence and destinations of one item, each. */
export const MANAGED_BOT_ITEM_MAX_LINKS = 20

/** Open items of one person at one bot. */
export const MANAGED_BOT_ITEM_MAX_OPEN = 200
/** When nothing is heard of what an item waits for, somebody looks after this long. */
export const MANAGED_BOT_ITEM_CHECK_AFTER_MS = 3 * 86_400_000
/** The longest an item waits without a look. */
export const MANAGED_BOT_ITEM_CHECK_MAX_MS = 90 * 86_400_000

/** The chat services whose threads an item can name. */
export const MANAGED_BOT_ITEM_THREAD_DOORS = ["slack", "google-chat", "telegram", "discord", "feishu", "lark", "imessage"] as const
export type ManagedBotItemThreadDoor = (typeof MANAGED_BOT_ITEM_THREAD_DOORS)[number]

/** Who has to do the next step. A bot works on it in a chat; the operator does it in person. */
export type ManagedBotItemAssignee = { readonly kind: "bot"; readonly id: string; readonly name: string } | { readonly kind: "operator" }

export interface ManagedBotItemIssue {
  readonly id: string
  /** Null when nothing on this computer knows it now. */
  readonly state: string | null
}

export interface ManagedBotItemPullRequest {
  readonly repository: string
  readonly number: number
  readonly url: string
  /** The commit this item is about. */
  readonly head: string
  /** What GitHub has now. All null when nothing on this computer knows it. */
  readonly state: PullRequestState | null
  readonly currentHead: string | null
  /** Of `head` only. Null also when the pull request has moved on to another commit. */
  readonly checks: PrChecksState | null
  /** The pull request has another commit than the item, so its checks and its merge say nothing about this one. */
  readonly superseded: boolean
}

export interface ManagedBotItemWorker {
  /** An agent, or a job of a bot (`mbj_…`). */
  readonly ref: string
  /** `unknown`: nobody could tell. It counts as running. */
  readonly status: "running" | "ended" | "unknown"
}

/** What wakes a waiting item. `other`: something Overdeck cannot see, so only the time does. `issue` and `pull-request` are those of the item. */
export type ManagedBotItemWake = { readonly kind: "time" | "issue" | "pull-request" | "other" } | { readonly kind: "worker"; readonly ref: string }

export interface ManagedBotItemWait {
  readonly reason: string
  readonly on: ManagedBotItemWake
  readonly since: string
  /** Then it wakes in any case. */
  readonly checkAt: string
}

/**
 * What an item in `needs-you` hangs on, from the record of the question or of the step itself. A question asks for a fact or a
 * choice. Consent lets the bot do one exact step, and is given in "Requests and approvals" only.
 */
export type ManagedBotItemDecision =
  | {
    readonly kind: "question"
    readonly id: string
    readonly title: string
    readonly context: string
    readonly choices: readonly { readonly label: string; readonly effect: string }[]
    readonly recommended: number | null
    readonly allowFreeAnswer: boolean
    /** Whether the reader is the one who answers. */
    readonly yours: boolean
  }
  | { readonly kind: "consent"; readonly id: string; readonly action: string; readonly expiresAt: string; readonly yours: boolean }

/** Something that is not over, so the item cannot be done yet. */
export interface ManagedBotItemDependency {
  readonly kind: "issue" | "pull-request" | "worker" | "question" | "consent"
  readonly ref: string
  /** In plain words, such as "superseded by another commit". */
  readonly state: string
}

/** Somebody who may read what became of the item, and only in the words of `summary`. */
export interface ManagedBotItemDestination {
  readonly principal: ManagedBotPrincipal
  readonly summary: string
}

export interface ManagedBotItem {
  readonly detail: "full"
  readonly id: string
  readonly botId: string
  readonly botName: string
  readonly title: string
  readonly state: ManagedBotItemState
  /** Goes up with every change but a comment. A change names the one it was made for. */
  readonly version: number
  readonly urgent: boolean
  readonly dueAt: string | null
  readonly projectKey: string | null
  /** For whom the bot does it. */
  readonly owner: ManagedBotPrincipal
  readonly mine: boolean
  readonly assignee: ManagedBotItemAssignee
  /** The chat it came from; null when it has none, or when the reader is not in it. */
  readonly chat: { readonly id: string; readonly title: string } | null
  readonly thread: { readonly door: ManagedBotItemThreadDoor; readonly key: string } | null
  /** The event outside Overdeck that made it. */
  readonly event: string | null
  readonly issue: ManagedBotItemIssue | null
  readonly pullRequest: ManagedBotItemPullRequest | null
  readonly workers: readonly ManagedBotItemWorker[]
  /** Addresses or short notes that show what was done. */
  readonly evidence: readonly string[]
  readonly destinations: readonly ManagedBotItemDestination[]
  readonly wait: ManagedBotItemWait | null
  readonly decision: ManagedBotItemDecision | null
  /** Empty for an item that is over. */
  readonly dependencies: readonly ManagedBotItemDependency[]
  /** Why the bot has not been told the last news yet; null when it has. */
  readonly undelivered: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** All that a reporting destination gets. */
export interface ManagedBotItemSummary {
  readonly detail: "summary"
  readonly id: string
  readonly botId: string
  readonly botName: string
  readonly state: ManagedBotItemState
  readonly summary: string
  readonly updatedAt: string
}

/** One line of the history. `text` is a comment or a reason. */
export interface ManagedBotItemEvent {
  readonly seq: number
  /** The version it led to. */
  readonly version: number
  readonly action: string
  readonly from: ManagedBotItemState | null
  readonly to: ManagedBotItemState
  readonly by: string
  readonly text: string | null
  readonly at: string
}

export interface ManagedBotItemDetail {
  readonly item: ManagedBotItem | ManagedBotItemSummary
  /** Newest first. Empty for a reporting destination. */
  readonly history: readonly ManagedBotItemEvent[]
}

/** What a new item says and links to. `event` counts once for each person at a bot, whatever number of times it comes. */
export interface ManagedBotItemInput {
  readonly title: string
  readonly operationId: string
  readonly project?: string | null
  readonly urgent?: boolean
  readonly dueAt?: string | null
  readonly chat?: string | null
  readonly thread?: { readonly door: ManagedBotItemThreadDoor; readonly key: string } | null
  readonly event?: string | null
  readonly issue?: string | null
  /** `head` may be left out when this computer knows the pull request: then it is the commit it has now. */
  readonly pullRequest?: { readonly ref: string; readonly head?: string } | null
}

/**
 * - `edit` replaces the fields it names. - `comment` adds a line to the history and needs no version.
 * - `link` adds a worker or a piece of evidence. - `share` and `unshare` change who reads the summary.
 */
export type ManagedBotItemChange =
  | ({ readonly action: "edit"; readonly version: number; readonly operationId: string } & Partial<Pick<ManagedBotItemInput, "title" | "urgent" | "dueAt" | "issue" | "pullRequest">>)
  | { readonly action: "comment"; readonly text: string; readonly operationId: string }
  | { readonly action: "link"; readonly worker?: string; readonly evidence?: string; readonly version: number; readonly operationId: string }
  | { readonly action: "share"; readonly principal: Pick<ManagedBotPrincipal, "kind" | "id">; readonly summary: string; readonly version: number; readonly operationId: string }
  | { readonly action: "unshare"; readonly principal: Pick<ManagedBotPrincipal, "kind" | "id">; readonly version: number; readonly operationId: string }

/**
 * What moves an item on. An item that is `done` or `canceled` stays so.
 *
 * - `start`: work on it now. - `wait`: something outside has to happen first. - `reply` tells the bot something about it.
 * - `ask`: a person has to decide. `ask` is a new question of the bot; `question` and `effect` name one that is there already.
 * - `answer`: the operator, to exactly this question. - `assign`: to the operator, or to a bot its person may use.
 * - `done`: `override` is the reason of the operator to close it although something is not over.
 */
export type ManagedBotItemMove = { readonly operationId: string } & (
  | { readonly action: "start"; readonly version: number }
  | { readonly action: "wait"; readonly version: number; readonly reason: string; readonly on: ManagedBotItemWake; readonly checkAt?: string }
  | { readonly action: "ask"; readonly version: number; readonly ask?: Readonly<Record<string, unknown>>; readonly question?: string; readonly effect?: string }
  | { readonly action: "answer"; readonly question: string; readonly answer: string }
  | { readonly action: "reply"; readonly text: string }
  | { readonly action: "assign"; readonly version: number; readonly to: { readonly kind: "bot"; readonly id: string } | { readonly kind: "operator" }; readonly reason?: string }
  | { readonly action: "done"; readonly version: number; readonly text?: string; readonly override?: string }
  | { readonly action: "cancel"; readonly version: number; readonly text?: string }
)
