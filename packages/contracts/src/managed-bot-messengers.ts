/**
 * PAN-8195: Telegram and Discord bots that the operator connects with a token of their own. See docs/managed-bots/messengers.md.
 *
 * Overdeck talks to these services from this computer, without overdeck.ai in between. The named bots stand behind such a connection
 * like behind a Slack workspace (`managed-bot-routes.ts`). No answer here ever holds a token.
 *
 * PAN-8196: Feishu and Lark as well. They are two services with the same software: an app, its people and its chats exist in one of
 * them only. And Messages (`imessage`) on the Mac that runs Overdeck, where the account of the signed-in user is the bot, or a helper in
 * the user's chat with themselves. See docs/managed-bots/localchat.md.
 */
import type { DelegationProvider } from "./factory-bridge"

export const MANAGED_BOT_MESSENGER_PROVIDERS = ["telegram", "discord", "feishu", "lark", "imessage"] as const
export type ManagedBotMessengerProvider = (typeof MANAGED_BOT_MESSENGER_PROVIDERS)[number]
export const isManagedBotMessenger = (provider: string): provider is ManagedBotMessengerProvider => (MANAGED_BOT_MESSENGER_PROVIDERS as readonly string[]).includes(provider)

/** Every service whose messages can wait in "To approve". `shared-session`: guests of a shared session. `team`: teammates with a member credential (PAN-7885).
 * `machine` and `app`: a linked machine or a connected app of somebody else (PAN-7886). */
export type MessageService = DelegationProvider | ManagedBotMessengerProvider | "shared-session" | "team" | "machine" | "app"

/**
 * How its receiver does. `other-receiver`: another program takes the messages of this bot. `webhook-set`: the service sends them to
 * an address. In both cases Overdeck changes nothing by itself. `token-refused`: it needs a new token. `account-changed`: the service
 * names another account than the one that the operator confirmed. `host-missing`: another computer receives for it, and this one never
 * takes that over by itself. `permission-missing`: the service, or macOS, does not let Overdeck do its part any more.
 */
export type ManagedBotMessengerHealth = "starting" | "receiving" | "offline" | "token-refused" | "other-receiver" | "webhook-set" | "account-changed" | "host-missing" | "permission-missing" | "off"

export interface ManagedBotMessengerPerson {
  /** The id that the service gives them. */
  readonly id: string
  readonly label: string
}

/** One thing that the bot needs or can have at the service, and whether it has it. */
export interface ManagedBotMessengerCheckLine {
  readonly label: string
  readonly isOk: boolean
  /** What to do about it there; null when there is nothing. */
  readonly hint: string | null
}

export type ManagedBotMessagesMode = "self" | "separate"

/** PAN-8196: what a connection belongs to besides the bot itself. Overdeck stops when the service names something else later. */
export interface ManagedBotMessengerBinding {
  /** The tenant of an app in Feishu or Lark, or the Apple account in Messages. */
  readonly account: ManagedBotMessengerPerson
  /** How the service names the bot as a writer. */
  readonly self: string
  /** Only in Messages. `self`: the operator writes to their own address. `separate`: the Mac has an account for the bot alone. */
  readonly mode?: ManagedBotMessagesMode
}

/** The bot as the service itself describes it. */
export interface ManagedBotMessengerIdentity {
  readonly provider: ManagedBotMessengerProvider
  /** The id of the bot at the service. */
  readonly installationId: string
  /** With `@`. It posts the answers of every named bot behind it. */
  readonly username: string
  readonly name: string
  /** Opens the bot, or adds it to a server. */
  readonly link: string
  readonly checks: readonly ManagedBotMessengerCheckLine[]
  /** Null where the token alone says everything. */
  readonly binding: ManagedBotMessengerBinding | null
}

/** `POST /api/managed-bots/messengers/check`: what a token belongs to. Changes nothing, here or there. */
export interface ManagedBotMessengerCheck extends ManagedBotMessengerIdentity {
  /** The service sends the messages of this bot to an address already. Connecting would end that, so the operator confirms it by its host. */
  readonly webhook: { readonly host: string; readonly pending: number } | null
  readonly isConnected: boolean
  /** The computer that would receive for it. */
  readonly hostLabel: string
}

export interface ManagedBotMessengerView extends ManagedBotMessengerIdentity {
  readonly state: "active" | "off"
  /** Raised by every change. A change names the version it was made from. */
  readonly version: number
  readonly health: ManagedBotMessengerHealth
  /** The computer that receives for it. */
  readonly hostLabel: string
  /** The operator, once they linked their own account. Null: nobody can write to it yet. */
  readonly owner: ManagedBotMessengerPerson | null
  /** Who else may write to it. What they write waits for the operator, and they can ask only the bots they were given. */
  readonly people: readonly ManagedBotMessengerPerson[]
  /** Where it has been seen, for the places of a bot. */
  readonly places: readonly ManagedBotMessengerPerson[]
  /** The roles of its servers in Discord, which can stand for the people who have them. */
  readonly roles: readonly ManagedBotMessengerPerson[]
  readonly lastReceivedAt: string | null
  /** Messages that came too late, because Overdeck was off for longer than half an hour. */
  readonly skipped: number
  readonly connectedAt: string
}

/** `GET /api/managed-bots/messengers` */
export interface ManagedBotMessengersOverview {
  readonly messengers: readonly ManagedBotMessengerView[]
}

/** `POST /api/managed-bots/messengers`: connects a bot, or gives a connected one a new token. */
export interface ManagedBotMessengerInput {
  readonly provider: ManagedBotMessengerProvider
  /** Of an app in Feishu or Lark: `<app id>:<app secret>`. For Messages: `consent:<mode>`, the yes of the operator to read and send on this Mac. */
  readonly token: string
  /** The account that the check showed. When the token or the Mac names another one by now, nothing is connected. */
  readonly installationId: string
  /** The host of the webhook that the operator read and lets go; null for none. */
  readonly replaceWebhook: string | null
  /** The version of the connection that gets a new token; null for a new one. */
  readonly version: number | null
  readonly operationId: string
}

/** Messages runs on a Mac only. With the refusal `unsupported-host` come the linked computers that are one. */
export interface ManagedBotMac {
  readonly environmentId: string
  readonly label: string
}

/** `POST /api/managed-bots/messengers/:id/change`, where the id is `<provider>:<installation id>`. */
export type ManagedBotMessengerChange = { readonly version: number; readonly operationId: string } & (
  /** Ends the receiver, and what waits to be sent. The token is deleted here. */
  | { readonly action: "disconnect" }
  /** Takes somebody off the list, and every access to a named bot that they had from there. */
  | { readonly action: "remove-person"; readonly person: string }
)

/** `POST /api/managed-bots/messengers/:id/code`. `owner`: for the operator's own account. `person`: for somebody else. */
export interface ManagedBotMessengerCodeInput {
  readonly for: "owner" | "person"
}

/** Works once, and for a short time. Whoever sends it to the bot is that person; it gives access to no bot. */
export interface ManagedBotMessengerCode {
  readonly code: string
  /** Telegram sends the code when somebody opens it. In Discord it opens the bot, and they send `link <code>` themselves. */
  readonly link: string | null
  readonly expiresAt: string
}

/** `POST /api/managed-bots/messengers/:id/test`: one fixed sentence to the operator's own direct chat with the bot, and to nobody else. */
export interface ManagedBotMessengerTestInput {
  readonly operationId: string
}

/** The answer, under `test`. */
export interface ManagedBotMessengerTest {
  /** The operator, as the service names them. */
  readonly sentTo: string
  /** The bot, as `managedBotMessengerKey` writes it. */
  readonly as: string
  /** The computer that sent it. */
  readonly from: string
}

export const managedBotMessengerKey = ({ provider, installationId }: Pick<ManagedBotMessengerIdentity, "provider" | "installationId">): string => `${provider}:${installationId}`
