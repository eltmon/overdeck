/**
 * PAN-8198: sharing a managed bot with named people.
 *
 * A membership is an access of one person at one bot. It stands on a grant (`managed-bot-authority.ts`), which is what every
 * door of the server asks: without the grant there is no membership. Nobody gets the right to approve a step with it, and only
 * the operator administers.
 */
import type { ManagedBotChatView } from "./managed-bot-chats"
import type { ManagedBotGranteeKind, ManagedBotJobRight, ManagedBotPrincipal } from "./managed-bot-authority"
import type { ManagedBotStatus } from "./managed-bots"

/** Whom an invitation can name: a teammate, or the operator of a linked computer. */
export const MANAGED_BOT_INVITEE_KINDS = ["member", "machine"] as const satisfies readonly ManagedBotGranteeKind[]
export type ManagedBotInviteeKind = (typeof MANAGED_BOT_INVITEE_KINDS)[number]

export const MANAGED_BOT_INVITED_ROLES = ["member", "viewer"] as const
export type ManagedBotInvitedRole = (typeof MANAGED_BOT_INVITED_ROLES)[number]
/** `owner`: the operator of the computer that keeps the bot. Nobody is invited as one. */
export type ManagedBotRole = "owner" | ManagedBotInvitedRole
/** `revoked` is final. Coming back takes a new invitation. */
export type ManagedBotMemberStatus = "active" | "paused" | "revoked"

/** Each is decided on its own. Approving is not among them: that is the operator in person (`ManagedBotRight`). */
export type ManagedBotMemberRight = "view" | "ask" | "answer" | "stop" | "administer"

export const MANAGED_BOT_ROLE_RIGHTS: Readonly<Record<ManagedBotRole, readonly ManagedBotMemberRight[]>> = {
  owner: ["view", "ask", "answer", "stop", "administer"],
  member: ["view", "ask", "answer", "stop"],
  viewer: ["view"],
}

/** What the grant behind a role gives. `reply` lets the bot answer a member without a decision of the operator each time. */
export const MANAGED_BOT_ROLE_GRANTS: Readonly<Record<ManagedBotInvitedRole, readonly ManagedBotJobRight[]>> = {
  member: ["view", "request", "reply", "stop"],
  viewer: ["view"],
}

export const MANAGED_BOT_INVITE_DEFAULT_HOURS = 72
export const MANAGED_BOT_INVITE_MAX_HOURS = 24 * 7

/** An invitation nobody has used. The code itself is shown once and not kept. */
export interface ManagedBotInvite {
  readonly id: string
  readonly botId: string
  readonly principal: ManagedBotPrincipal
  readonly role: ManagedBotInvitedRole
  /** Null: every project the bot may work in. */
  readonly projects: readonly string[] | null
  readonly expiresAt: string
}

export interface ManagedBotMember {
  readonly id: string
  readonly label: string
  readonly role: ManagedBotRole
  readonly status: ManagedBotMemberStatus
  readonly rights: readonly ManagedBotMemberRight[]
  /** Only for the operator. */
  readonly principal?: ManagedBotPrincipal
  readonly projects?: readonly string[] | null
  /** Raised by every change. A change names the revision it was made from. */
  readonly revision: number
}

/** `GET /api/managed-bots/:id/members` */
export interface ManagedBotMembers {
  readonly members: readonly ManagedBotMember[]
  /** Only for the operator. */
  readonly invites: readonly ManagedBotInvite[]
}

/** All that a person reads about a bot that is shared with them. Nothing else of its computer is in here. */
export interface SharedManagedBot {
  readonly id: string
  /** The computer that keeps the bot and decides who is in. */
  readonly hostId: string
  readonly hostLabel: string
  readonly name: string
  readonly handle: string
  readonly status: ManagedBotStatus
  /** Those the person may ask about. */
  readonly projects: readonly string[]
  readonly role: ManagedBotRole
  readonly rights: readonly ManagedBotMemberRight[]
  /** Its computer cannot be reached now, so this is what it said last. */
  readonly away?: true
}

/** `GET /api/managed-bots/:id/shared` */
export interface SharedManagedBotWork {
  readonly bot: SharedManagedBot
  readonly work: readonly ManagedBotChatView[]
}

/** `GET /api/managed-bots/:id/shared/events`. After `ended` nothing more comes. */
export type SharedManagedBotEvent = { readonly type: "changed" } | { readonly type: "ended" }

// Questions and handoffs between bots.

/** Both computers must speak the same version. Otherwise nothing is sent. */
export const MANAGED_BOT_HANDOFF_VERSION = 1
/** A asks B, B asks C, and so on: how many such steps one request may take. */
export const MANAGED_BOT_HANDOFF_MAX_HOPS = 4
export const MANAGED_BOT_HANDOFF_MAX_FILES = 4

/** `question`: wants an answer. `handoff`: the other bot takes the task over and says how it ended. */
export type ManagedBotHandoffKind = "question" | "handoff"

/**
 * - `sending`: kept here; the other computer has not said yet that it has it.
 * - `acknowledged`, `running`: it has it; the bot works on it.
 * - `unknown`: it may have it, and it has not answered. Only its next answer changes that.
 * - `answered`, `refused`, `failed`, `cancelled`: over.
 */
export type ManagedBotHandoffStatus = "sending" | "acknowledged" | "running" | "unknown" | "answered" | "refused" | "failed" | "cancelled"

/**
 * What the operator of one computer allows between a bot of it and one other bot, or the people in the rooms of one linked
 * computer. It only narrows: the other computer still asks for its own grant.
 */
export interface ManagedBotPeer {
  /** `<computer>/<bot>`, or `<computer>` for its rooms. */
  readonly peer: string
  readonly label: string
  /** This bot may send to it. */
  readonly send: boolean
  /** It may send to this bot. */
  readonly receive: boolean
  /** Files may go along. Never without this. */
  readonly files: boolean
  /** Null: no limit beside those of the bots. */
  readonly projects: readonly string[] | null
  readonly skills: readonly string[] | null
  readonly maxUsd: number | null
  /** 0: never set. */
  readonly revision: number
}

/** Who asked first. It stays the same through every step. It is a name to show and gives no right. */
export interface ManagedBotHandoffOrigin {
  readonly hostId: string
  readonly botId: string | null
  readonly label: string
}

export interface ManagedBotHandoffEvent {
  readonly event: string
  readonly code: string | null
  readonly at: string
}

export interface ManagedBotHandoffView {
  readonly id: string
  /** The same on every computer that the request went through. */
  readonly correlationId: string
  readonly direction: "out" | "in"
  readonly kind: ManagedBotHandoffKind
  /** `<computer>/<bot>`; null for a person in a room. */
  readonly from: string | null
  readonly to: string
  readonly origin: ManagedBotHandoffOrigin
  readonly projectKey: string | null
  readonly files: number
  readonly status: ManagedBotHandoffStatus
  readonly code: string | null
  readonly text: string
  readonly reply: string | null
  /** The post the reply belongs under. */
  readonly roomId: string | null
  readonly postId: string | null
  /** `asked`: the other computer has not confirmed the stop. */
  readonly cancel: "asked" | "confirmed" | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly history: readonly ManagedBotHandoffEvent[]
}
