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
