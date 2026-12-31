/**
 * PAN-8188: the chats of a managed bot. Each person has one private Home at a bot, and any number of side
 * chats: one per job, per thread of a channel, or started by hand.
 *
 * A chat keeps its own history. The Overdeck conversation behind it can be replaced (another agent, a
 * lost session) without a change to what the people in the chat read.
 */
import type { ManagedBotPrincipal } from "./managed-bot-authority"
import type { ManagedBotRuntime } from "./managed-bots"

export type ManagedBotChatKind = "home" | "side"

export const MANAGED_BOT_CHAT_TITLE_MAX = 80
/** How many messages may wait in one chat. */
export const MANAGED_BOT_CHAT_MAX_WAITING = 20

/**
 * What became of a message a person sent.
 * - `waiting`: stored. Nothing was given to the agent yet, so it can be cancelled.
 * - `sending`: on its way to the agent.
 * - `working`: the agent has it. `answered`: the answer is in the chat.
 * - `failed`: it surely did not arrive, or the agent ended without an answer.
 * - `unknown`: Overdeck stopped while it was on its way. It is not sent again until that is clear.
 */
export type ManagedBotChatMessageStatus = "waiting" | "sending" | "working" | "answered" | "failed" | "unknown" | "cancelled"

export interface ManagedBotChatFile {
  readonly id: string
  readonly name: string
  readonly size: number
}

export interface ManagedBotChatMessage {
  readonly id: string
  /** Rises within the chat. */
  readonly seq: number
  /** `notice` is a fixed text of Overdeck. */
  readonly from: "person" | "bot" | "notice"
  /** Who wrote it; null for the bot and for a notice. */
  readonly author: string | null
  readonly mine: boolean
  readonly text: string
  readonly files: readonly ManagedBotChatFile[]
  /** Null for a message that is not from a person. */
  readonly status: ManagedBotChatMessageStatus | null
  /** Why it waits or failed, as a fixed code. */
  readonly code: string | null
  readonly at: string
}

export interface ManagedBotChatView {
  readonly id: string
  readonly botId: string
  readonly kind: ManagedBotChatKind
  readonly title: string
  readonly projectKey: string | null
  readonly runtime: ManagedBotRuntime
  /** Whether the caller owns the chat. Others were let in, and read only what came after that. */
  readonly mine: boolean
  readonly closedAt: string | null
  readonly unread: number
  readonly lastMessageAt: string | null
  /** An older conversation of the owner that this chat goes on with. Only the owner sees its name. */
  readonly adoptedConversation: string | null
  readonly revision: number
}

/** Somebody the owner let into a side chat. */
export interface ManagedBotChatMember {
  readonly principal: ManagedBotPrincipal
  readonly joinedAt: string
}

/** What taking over a conversation would do. `token` names the state that was shown; adopting repeats it. */
export interface ManagedBotAdoptionPreview {
  readonly conversation: string
  readonly title: string | null
  readonly projectKey: string
  /** Where it works, and what the bot will be able to read. */
  readonly folder: string
  readonly runtime: ManagedBotRuntime
  /** It is stopped, because it has to start again behind the boundary of a bot. */
  readonly running: boolean
  readonly token: string
}
