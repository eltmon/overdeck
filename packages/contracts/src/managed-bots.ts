/**
 * PAN-8186: a managed bot is a named identity Overdeck keeps for a bot that will run on one of the
 * operator's computers. It is not a connected bot (an external MCP client that signed in): that one
 * keeps its own client id and tokens, and nothing here changes it.
 *
 * The server (`src/lib/overdeck/managed-bot-records.ts`, `services/managed-bots/`), the CLI and the
 * dashboard share these shapes, limits and the handle rule. No field holds a secret.
 */
import type { EffortLevel } from "./effort"
import type { RuntimeName } from "./harness-behavior"

export const MANAGED_BOT_NAME_MAX = 60
export const MANAGED_BOT_HANDLE_MAX = 40
export const MANAGED_BOT_PURPOSE_MAX = 2_000
export const MANAGED_BOT_MAX_PROJECTS = 100
export const MANAGED_BOT_MAX_SKILLS = 50

/** The avatars a bot can have. A reference is one of these ids, never a URL, so showing a bot loads nothing. */
export const MANAGED_BOT_AVATARS = ["bot", "wrench", "search", "shield", "book", "rocket", "chart", "bell"] as const
export type ManagedBotAvatar = (typeof MANAGED_BOT_AVATARS)[number]

export type ManagedBotStatus = "active" | "paused" | "archived"

/** What a bot runs with. Stored resolved, so a later change of a default never changes a saved bot. */
export interface ManagedBotRuntime {
  harness: RuntimeName
  model: string
  effort: EffortLevel
}

export interface ManagedBotProfile {
  /** `mb_` and 32 hex digits. Never reused, and never changed by a rename. */
  id: string
  ownerId: string
  /** The environment id of the computer the bot runs on. Fixed at creation. */
  hostId: string
  /** The computer's name when the bot was saved; shown when the link to it is gone. */
  hostLabel: string
  /** Unique on its host, archived bots included. A rename keeps it. */
  handle: string
  name: string
  purpose: string
  avatar: ManagedBotAvatar
  runtime: ManagedBotRuntime
  /** Keys of the projects (as registered on the host) the bot may work in. */
  projects: string[]
  skills: string[]
  status: ManagedBotStatus
  /** The operator switched off that it adds new items (PAN-8190). It changes nothing else about the bot. */
  itemsOff?: true
  /** Raised by every change. An edit names the revision it was made from. */
  revision: number
  createdAt: string
  updatedAt: string
  pausedAt: string | null
  archivedAt: string | null
}

/** The fields a person gives. Absent runtime fields come from the configured defaults. */
export interface ManagedBotInput {
  hostId?: string
  name: string
  handle?: string
  purpose?: string
  avatar?: ManagedBotAvatar
  harness?: RuntimeName
  model?: string
  effort?: EffortLevel
  projects?: string[]
  skills?: string[]
}

export type ManagedBotEdit = Partial<Omit<ManagedBotInput, "hostId">>
export type ManagedBotField = keyof ManagedBotInput

export type ManagedBotErrorCode =
  | "invalid-field"
  | "invalid-request"
  | "no-default-model"
  | "stale-revision"
  | "handle-taken"
  | "host-not-linked"
  | "host-projects-unknown"
  | "bot-archived"
  | "operation-reused"
  | "unknown-bot"

export interface ManagedBotError {
  code: ManagedBotErrorCode
  error: string
  /** The input the error is about, when it is about one. */
  field?: ManagedBotField
  /** For `stale-revision`: the revision the bot has now. */
  revision?: number
}

/** Whether the bot's computer can be reached now. `not-linked`: its link was removed or revoked. */
export type ManagedBotAvailability = "available" | "connecting" | "unavailable" | "not-linked"

export interface ManagedBotEntry extends ManagedBotProfile {
  kind: "managed"
  /** `<hostId>/<id>` */
  qualifiedId: string
  availability: ManagedBotAvailability
  /** Tasks handed to the bot that have not ended. */
  inFlight: number
}

/** An external bot that signed in to this Overdeck. Its tokens are managed where it was connected. */
export interface ConnectedBotEntry {
  kind: "connected"
  /** The OAuth client id, `odc_…`. */
  id: string
  name: string
  product: string | null
  level: string
  lastUsedAt: string | null
}

export type BotDirectoryEntry = ManagedBotEntry | ConnectedBotEntry

/** `GET /api/managed-bots` */
export interface BotDirectory {
  bots: BotDirectoryEntry[]
  /** Whether this caller may create and change managed bots. */
  mayManage: boolean
}

/** One match of a name that names more than one bot. */
export interface BotDirectoryCandidate {
  kind: BotDirectoryEntry["kind"]
  /** What to pass instead of the name. */
  id: string
  name: string
  handle: string | null
  host: string | null
  status: ManagedBotStatus | null
}

const MANAGED_BOT_ID = /^mb_[0-9a-f]{32}$/
const MANAGED_BOT_HANDLE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function isManagedBotId(value: unknown): value is string {
  return typeof value === "string" && MANAGED_BOT_ID.test(value)
}

/** One id for the bot across machines: `<host environment id>/<bot id>`. */
export function managedBotQualifiedId(bot: Pick<ManagedBotProfile, "hostId" | "id">): string {
  return `${bot.hostId}/${bot.id}`
}

/** `Release Écho!` → `release-echo`; `@Ops` → `ops`. Null when nothing usable is left. */
export function normalizeManagedBotHandle(text: string): string | null {
  const handle = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MANAGED_BOT_HANDLE_MAX)
    .replace(/^-+|-+$/g, "")
  return MANAGED_BOT_HANDLE.test(handle) ? handle : null
}
