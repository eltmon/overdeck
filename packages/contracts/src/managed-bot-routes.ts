/**
 * PAN-8194: which named bot gets a message from a connected chat or tracker, and where its answer goes.
 * See docs/managed-bots/routes.md.
 *
 * A route joins one bot and one connection (a Slack workspace, a person's Google Chat, a GitHub App installation,
 * a Linear workspace, a bot of the operator in Telegram, Discord, Feishu, Lark or Messages). It gives nobody a right: who may ask is a grant at the bot (`managed-bot-authority.ts`).
 */
import type { ManagedBotStatus } from "./managed-bots"

export const MANAGED_BOT_ROUTE_PROVIDERS = ["slack", "google-chat", "github", "linear", "telegram", "discord", "feishu", "lark", "imessage"] as const
export type ManagedBotRouteProvider = (typeof MANAGED_BOT_ROUTE_PROVIDERS)[number]
/** In a chat a place can have a default bot. In a tracker a place is a repository or a team that the bot may work for. */
export const isManagedBotChatRoute = (provider: ManagedBotRouteProvider): provider is Exclude<ManagedBotRouteProvider, "github" | "linear"> => provider !== "github" && provider !== "linear"

/** Stands for the direct messages of a chat in the list of places. */
export const MANAGED_BOT_ROUTE_DIRECT = "direct"
export const MANAGED_BOT_ROUTE_MAX_PLACES = 100
export const MANAGED_BOT_ROUTE_MAX_REQUESTERS = 100
const ID_MAX = 200

/** A channel, a space, a repository (`owner/name`) or a team key. */
export interface ManagedBotRoutePlace {
  readonly id: string
  readonly label: string
}

export interface ManagedBotRouteRequester {
  /** The provider's id of the person, without the connection: that comes from the route. */
  readonly id: string
  readonly label: string
}

/** What a person gives for a route. */
export interface ManagedBotRouteFields {
  /** The bot takes a message without a name from these places. Each place has at most one such bot. */
  readonly places: readonly ManagedBotRoutePlace[]
  /** False: the bot can be named only in `places`. Always false in a tracker. */
  readonly anywhere: boolean
  /** The project its conversations work in; null for none. */
  readonly projectKey: string | null
  /** The user id of a Slack app of its own, so that a mention of that app means this bot. Null: it is named by its handle. */
  readonly identity: string | null
}

export type ManagedBotRouteState = "active" | "off"

export interface ManagedBotRoute extends ManagedBotRouteFields {
  /** `mbrt_` and 32 hex digits. */
  readonly id: string
  readonly botId: string
  /** The computer of the bot. The route is on the computer that the messages reach. */
  readonly hostId: string
  readonly provider: ManagedBotRouteProvider
  readonly installationId: string
  readonly state: ManagedBotRouteState
  /** Raised by every change. A change names the version it was made from. */
  readonly version: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** One connection of this Overdeck that a bot can be put behind. */
export interface ManagedBotRouteConnection {
  readonly provider: ManagedBotRouteProvider
  readonly installationId: string
  readonly label: string
  /** What people mention to reach Overdeck there: `@Overdeck`. It posts the answers, whichever bot wrote them. */
  readonly postsAs: string
  /** Who may give Overdeck work from there. Null: the provider decides, and the operator names people by hand. */
  readonly people: readonly ManagedBotRouteRequester[] | null
}

export interface ManagedBotRouteView extends ManagedBotRoute {
  readonly botName: string
  readonly botHandle: string
  readonly botStatus: ManagedBotStatus
  readonly hostLabel: string
  /** Null: the connection is not there any more, or cannot be read now. */
  readonly connection: ManagedBotRouteConnection | null
  /** Who may ask the bot from this connection, as the grants say now. */
  readonly requesters: readonly (ManagedBotRouteRequester & { readonly grantId: string })[]
  /** What a person writes to reach the bot. */
  readonly example: string
}

/** `GET /api/managed-bots/routes` */
export interface ManagedBotRoutesOverview {
  readonly routes: readonly ManagedBotRouteView[]
  readonly connections: readonly ManagedBotRouteConnection[]
  /** Some connections could not be read: overdeck.ai or GitHub did not answer. */
  readonly connectionsUnread: boolean
}

/** Something that Overdeck took, or takes, to the thread that a bot was asked in. The words themselves are in the chat. */
export interface ManagedBotRouteDeliveryView {
  readonly id: string
  readonly what: "answer" | "file" | "notes" | "line"
  /** `held`: the answer waits in To approve. `unknown`: nobody can tell whether it arrived. `blocked`: it may not go there any more. */
  readonly state: "waiting" | "delivered" | "unknown" | "failed" | "blocked" | "held"
  /** Why it is not there, in a sentence. */
  readonly reason: string | null
  /** The person who asked. */
  readonly asker: string
  /** The place, as the route names it. */
  readonly place: string
  readonly at: string
  /** When it is tried again. */
  readonly nextAt: string | null
  /** The chat it comes from. */
  readonly chat: string | null
}

/** `GET /api/managed-bots/routes/:id/deliveries`, and `GET /api/managed-bots/chats/:id/deliveries` for one chat. Newest first. */
export interface ManagedBotRouteDeliveries {
  readonly deliveries: readonly ManagedBotRouteDeliveryView[]
}

/** `POST /api/managed-bots/:id/routes`, and `/preview` without `operationId`. */
export interface ManagedBotRouteInput extends ManagedBotRouteFields {
  readonly provider: ManagedBotRouteProvider
  readonly installationId: string
  readonly requesters: readonly ManagedBotRouteRequester[]
  readonly operationId: string
}

/** What a message would do. Nothing is sent and nothing is saved. */
export interface ManagedBotRoutePreview {
  readonly example: string
  /** The bot and the computer that take it. */
  readonly botName: string
  readonly hostLabel: string
  /** Who posts the answer in the thread. */
  readonly postsAs: string
  readonly lines: readonly string[]
}

/** `POST /api/managed-bots/routes/:id/change` */
export type ManagedBotRouteChange = { readonly version: number; readonly operationId: string } & (
  | { readonly action: "edit"; readonly fields: ManagedBotRouteFields; readonly requesters: readonly ManagedBotRouteRequester[] }
  /** New threads go to another bot. What was said before stays with the earlier one. */
  | { readonly action: "switch"; readonly botId: string }
  | { readonly action: "disconnect" }
)

/** What a message says first: the handles it names, and where its words begin. */
export interface ManagedBotAddress {
  /** Each once, in order. `bot:<handle>` can only mean a bot; `@<handle>` can also be somebody's name. */
  readonly named: readonly { readonly handle: string; readonly isCertain: boolean }[]
  readonly rest: string
}

const ADDRESS = /^[\s,:]*(@|bot:)([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w@/.-]*[\w@/])[,:]?/i

/**
 * The bots that the message is for. Only its first words count: a name further on, in a quotation or in an earlier
 * message is something people talk about.
 */
export function readManagedBotAddress(text: string): ManagedBotAddress {
  const named: { handle: string; isCertain: boolean }[] = []
  let rest = text
  for (let match = ADDRESS.exec(rest); match !== null; match = ADDRESS.exec(rest)) {
    const handle = match[2]!.toLowerCase()
    if (!named.some((known) => known.handle === handle)) named.push({ handle, isCertain: match[1] !== "@" })
    rest = rest.slice(match[0].length)
  }
  return { named, rest: named.length === 0 ? text : rest.trim() }
}

/** An id or a name from outside: short, one line, nothing invisible. */
export function isManagedBotRouteText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= ID_MAX && !/[\p{Cc}\p{Cf}]/u.test(value)
}
