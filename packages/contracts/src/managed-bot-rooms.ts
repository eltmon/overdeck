/**
 * PAN-8198: sharing a managed bot with named people.
 *
 * A membership is an access of one person at one bot. It stands on a grant (`managed-bot-authority.ts`), which is what every
 * door of the server asks: without the grant there is no membership. Nobody gets the right to approve a step with it, and only
 * the operator administers.
 */
import type { ManagedBotChatFile, ManagedBotChatView } from "./managed-bot-chats"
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

export const MANAGED_BOT_ROOM_NAME_MAX = 80
export const MANAGED_BOT_ROOM_TEXT_MAX = 16_000
export const MANAGED_BOT_ROOM_MEMBERS_MAX = 40
/** Bots that one post can ask. */
export const MANAGED_BOT_ROOM_ASKED_MAX = 8

/** A bot or a person in a room. Somebody who was taken out and comes back is a new member. */
export interface ManagedBotRoomMember {
  readonly id: string
  readonly kind: "bot" | "person"
  readonly name: string
  /** What stands before the slash of `address`. Two members can have the same one. */
  readonly handle: string
  /** `<handle>/<computer>`, and nobody else in the room has it. */
  readonly address: string
  /** The name of its computer; for a teammate `team`. */
  readonly computer: string
  /** It is a bot of a linked computer, or the operator of one. */
  readonly isRemote: boolean
  /** Null for a bot. Who reads only is a `viewer`. */
  readonly role: ManagedBotRole | null
  /** The reader. */
  readonly mine: boolean
}

/** What became of one bot that a post asked. */
export interface ManagedBotRoomRun {
  readonly id: string
  readonly member: string
  readonly name: string
  readonly computer: string
  readonly isRemote: boolean
  readonly status: ManagedBotHandoffStatus
  /** Null also when it is nothing for the reader. */
  readonly code: string | null
  /** `asked`: its computer has not confirmed the stop, so the bot may still work. */
  readonly cancel: "asked" | "confirmed" | null
  readonly reply: string | null
  /** The same on both computers. */
  readonly correlationId: string | null
  readonly updatedAt: string
}

export interface ManagedBotRoomPost {
  readonly id: string
  readonly seq: number
  /** The first post of its thread; null for that one. */
  readonly thread: string | null
  readonly author: string
  readonly mine: boolean
  readonly text: string
  readonly files: readonly ManagedBotChatFile[]
  readonly kind: ManagedBotHandoffKind
  /** Only its author and the people it names read it, with its answers. */
  readonly direct: boolean
  /** Names of everybody it is for. */
  readonly to: readonly string[]
  /** `scheduled`: nobody was asked yet. `deleted`: without its words, files and answers. */
  readonly state: "posted" | "scheduled" | "cancelled" | "deleted"
  readonly code: string | null
  /** When it was posted, or will be. */
  readonly at: string
  readonly runs: readonly ManagedBotRoomRun[]
  readonly mayDelete: boolean
  /** Only for the operator and the writer: computers that still have a copy of a deleted post. `gone`: not linked any more. */
  readonly copies: readonly { readonly computer: string; readonly state: "asked" | "gone"; readonly code: string | null }[]
}

/** Work that is not over and that the reader can see or stop. */
export interface ManagedBotRoomOpenRun {
  readonly id: string
  readonly name: string
  readonly computer: string
  readonly isRemote: boolean
  /** `waiting`: the bot has not begun, as far as this computer knows. */
  readonly state: "waiting" | "running"
  readonly isStopping: boolean
  readonly mayStop: boolean
}

export interface ManagedBotRoomSummary {
  readonly id: string
  /** The computer that keeps the room. */
  readonly hostId: string
  readonly hostLabel: string
  readonly name: string
  readonly projectKey: string | null
  readonly isClosed: boolean
  readonly role: ManagedBotRole
  readonly lastPostAt: string | null
  /** The posts that are not deleted, also direct and planned ones. Only for the operator who runs the room, else null. */
  readonly postCount: number | null
}

export interface ManagedBotRoomView extends ManagedBotRoomSummary {
  /** A change of the members names the revision it was made from. */
  readonly revision: number
  readonly members: readonly ManagedBotRoomMember[]
  /** Oldest first. */
  readonly posts: readonly ManagedBotRoomPost[]
  readonly hasMore: boolean
  readonly open: readonly ManagedBotRoomOpenRun[]
}

/** Whom the operator can take into a room: bots here and bots that linked computers share, and people who are in a bot here. */
export type ManagedBotRoomMemberInput =
  | { readonly bot: string }
  | { readonly person: { readonly kind: ManagedBotInviteeKind; readonly id: string }; readonly role: ManagedBotInvitedRole }

export interface ManagedBotRoomCandidates {
  readonly bots: readonly { readonly ref: string; readonly name: string; readonly computer: string; readonly isRemote: boolean }[]
  readonly people: readonly ManagedBotPrincipal[]
  readonly projects: readonly string[]
}

export interface ManagedBotRoomMentions<T> {
  /** Each once, in the order of the text. */
  readonly named: readonly T[]
  /** A name that two or more have. It names nobody. */
  readonly ambiguous: readonly { readonly name: string; readonly members: readonly T[] }[]
  readonly unknown: readonly string[]
}

const MENTION = /(?<![\p{L}\p{N}_./@-])@([a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?)(?![\p{L}\p{N}_@])/giu

/** The text with the whole address wherever it names `name`, exactly as `managedBotRoomMentions` finds it. */
export const withManagedBotRoomAddress = (text: string, name: string, address: string): string =>
  text.replace(MENTION, (mention, written: string) => (written.toLowerCase() === name ? `@${address}` : mention))

/** Letters, digits and hyphens of a name, as they stand after an `@`. */
export const managedBotRoomHandle = (name: string): string =>
  name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "")

/**
 * Whom a text names. The composer shows this and the server decides with it. There is no name for everybody, and a name that
 * two members have is never taken for one of them: only the whole address says which.
 */
export function managedBotRoomMentions<T extends Pick<ManagedBotRoomMember, "id" | "name" | "handle" | "address">>(text: string, members: readonly T[]): ManagedBotRoomMentions<T> {
  const named: T[] = []
  const ambiguous = new Map<string, readonly T[]>()
  const unknown = new Set<string>()
  for (const [, written] of text.matchAll(MENTION)) {
    const name = written!.toLowerCase()
    const meant = members.filter((member) => (name.includes("/") ? member.address === name : member.handle === name || managedBotRoomHandle(member.name) === name))
    if (meant.length === 0) unknown.add(name)
    else if (meant.length > 1) ambiguous.set(name, meant)
    else if (!named.includes(meant[0]!)) named.push(meant[0]!)
  }
  return { named, ambiguous: [...ambiguous].map(([name, who]) => ({ name, members: who })), unknown: [...unknown] }
}
