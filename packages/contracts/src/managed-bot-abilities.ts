/**
 * PAN-8189: what a managed bot can use besides its folder: skills, tools of connected accounts, and suggestions for its
 * memory. See docs/managed-bots/memory.md.
 *
 * A connected tool is one operation of one account, for one bot and one project. The account is named by an id of its own. No
 * field here holds a credential, an address with a key in it, or a header.
 */
import type { ManagedBotNoteKind } from "./managed-bot-memory"

/** Suggestions of one bot that wait for a decision. */
export const MANAGED_BOT_MAX_SUGGESTIONS = 20

/** An account a bot of this computer could use: an MCP server of the project, or of a skill pack that is on for the project. */
export interface ManagedBotAccount {
  /** `mba_…`. Another credential or another address makes another account, so what was allowed before does not cover it. */
  readonly id: string
  readonly projectKey: string
  /** The name of the server, for example `linear`. */
  readonly vendor: string
  /** The host it is reached at. */
  readonly host: string
  /** The connection of this bot it belongs to (`managed-bot-apps.ts`); absent for a server of the project. */
  readonly app?: string
}

/** One operation as the vendor describes it now. All of it is the vendor's text. */
export interface ManagedBotOperationOffer {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  /** The vendor says that it changes nothing. */
  readonly readOnly: boolean
  /** It writes something that nobody but the owner of the account sees, such as a draft, so the operator can let it run alone. Only Overdeck's own operations say so. */
  readonly staysPrivate?: boolean
  /** Names exactly this description. Allowing it repeats this, so nobody allows another one than they read. */
  readonly definition: string
}

export interface ManagedBotToolGrant {
  readonly id: string
  readonly botId: string
  readonly projectKey: string
  readonly account: string
  readonly vendor: string
  readonly operation: string
  readonly description: string
  /** The operator decides about each call. Always so for an operation that can change something. */
  readonly asks: boolean
  readonly createdAt: string
  /** Why it cannot be used now, in a sentence that says what to do. Null when it can. */
  readonly blocked: string | null
}

export interface ManagedBotSkillAbility {
  /** `name`, or `pack/name`. */
  readonly name: string
  readonly description: string
  readonly blocked: string | null
}

/** `GET /api/managed-bots/:id/abilities`: what the caller may know about the abilities of the bot. */
export interface ManagedBotAbilities {
  readonly skills: readonly ManagedBotSkillAbility[]
  readonly tools: readonly ManagedBotToolGrant[]
  /** Only for the operator in person. */
  readonly accounts: readonly ManagedBotAccount[]
  /** Why a server that was set up is not in `accounts`. */
  readonly problems: readonly string[]
  readonly mayGrant: boolean
}

/** What a bot asked to be remembered. It counts for nothing until the person it belongs to accepts it. */
export interface ManagedBotSuggestion {
  readonly id: string
  readonly botId: string
  readonly kind: ManagedBotNoteKind
  readonly projectKey: string | null
  readonly text: string
  readonly createdAt: string
}
