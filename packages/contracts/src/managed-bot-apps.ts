/**
 * PAN-8197: accounts of outside services that the operator connects for one managed bot and one project: Google, apps behind
 * Composio, and MCP servers of this computer. See docs/managed-bots/apps.md.
 *
 * A connection gives a bot nothing by itself. The operator allows each operation of it (`managed-bot-abilities.ts`), and an
 * operation that changes something waits for the operator each time. No field here holds a credential.
 */

/**
 * What a bot can do with Google. Each one is a sign-in of its own with the smallest access that does it: Google adds no access
 * to a sign-in of a desktop client later, and its file picker takes no second one.
 */
export const MANAGED_BOT_GOOGLE_ACCESS = {
  "mail.read": {
    label: "Read mail", does: "Search and read mail with the labels you choose, and start a rule when such a mail arrives.",
    host: "gmail.googleapis.com", scopes: ["https://www.googleapis.com/auth/gmail.readonly"], check: "restricted",
  },
  "mail.draft": {
    label: "Write drafts", does: "Write drafts, and send one after you have approved exactly that mail.",
    host: "gmail.googleapis.com", scopes: ["https://www.googleapis.com/auth/gmail.compose"], check: "restricted",
  },
  "calendar.read": {
    label: "Read calendars", does: "Look up events in your own calendars that you choose, and start a rule before a meeting.",
    host: "www.googleapis.com", scopes: ["https://www.googleapis.com/auth/calendar.events.owned.readonly"], check: "sensitive",
  },
  "calendar.write": {
    label: "Change calendars", does: "Create, change and delete events in your own calendars that you choose, each after your approval.",
    host: "www.googleapis.com", scopes: ["https://www.googleapis.com/auth/calendar.events.owned"], check: "sensitive",
  },
  files: {
    label: "Chosen files", does: "Read the Drive files you choose, and change Docs and Sheets among them, each after your approval.",
    host: "www.googleapis.com, docs.googleapis.com, sheets.googleapis.com", scopes: ["https://www.googleapis.com/auth/drive.file"], check: "none",
  },
} as const satisfies Record<string, { readonly label: string; readonly does: string; readonly host: string; readonly scopes: readonly string[]; readonly check: "none" | "sensitive" | "restricted" }>
export type ManagedBotGoogleAccess = keyof typeof MANAGED_BOT_GOOGLE_ACCESS

/** Where Composio is reached. It passes what a bot sends on to the app. */
export const MANAGED_BOT_COMPOSIO_HOST = "backend.composio.dev"

export const MANAGED_BOT_APP_KINDS = ["google", "composio", "host"] as const
export type ManagedBotAppKind = (typeof MANAGED_BOT_APP_KINDS)[number]

/** `pending`: nobody has finished the sign-in, so there is nothing to use. `signed-out`: the service refuses the sign-in now. */
export type ManagedBotAppState = "pending" | "connected" | "signed-out"

export const MANAGED_BOT_APP_LIMIT_MAX = 50
/** Minutes before a meeting at which its rules start. */
export const MANAGED_BOT_APP_LEAD_MINUTES = { min: 5, max: 240, usual: 15 } as const

export interface ManagedBotAppFile {
  readonly id: string
  readonly name: string
}

/** What the connection is kept to. A mail or calendar connection without an entry can reach nothing. */
export interface ManagedBotAppLimits {
  /** Names of Gmail labels. */
  readonly labels?: readonly string[]
  /** Ids of calendars, or `primary`. */
  readonly calendars?: readonly string[]
  readonly leadMinutes?: number
  /** Chosen in the file picker of Google. */
  readonly files?: readonly ManagedBotAppFile[]
  /** The Composio events that start the rules of the bot, each with its settings: `GITHUB_COMMIT_EVENT owner=acme repo=site`. */
  readonly events?: readonly string[]
}

/** An operation of the connection that the bot may use, and how it was used in the last 30 days. */
export interface ManagedBotAppTool {
  readonly id: string
  readonly operation: string
  readonly asks: boolean
  readonly uses: number
  readonly lastUsedAt: string | null
}

export interface ManagedBotApp {
  readonly id: string
  readonly botId: string
  readonly projectKey: string
  readonly kind: ManagedBotAppKind
  /** A `ManagedBotGoogleAccess`, the slug of a Composio toolkit, or the name of the MCP server. */
  readonly access: string
  readonly title: string
  /** The address of a Google account, the id of a Composio connection, or where the MCP server is. Null before the sign-in. */
  readonly account: string | null
  /** Who gets what the bot sends. */
  readonly host: string
  /** What the service was asked for, in its own words. */
  readonly scopes: readonly string[]
  readonly state: ManagedBotAppState
  readonly limits: ManagedBotAppLimits
  /** Each change names the version it was made on. */
  readonly version: number
  readonly tools: readonly ManagedBotAppTool[]
  /** What the person should know now, such as a break in the events. */
  readonly note: string | null
  readonly connectedAt: string | null
}

/** An MCP server that Claude Code has on this computer for all projects. */
export interface ManagedBotHostServer {
  readonly name: string
  readonly kind: "web" | "program"
  /** The host, or the name of the program. Never an argument, because that can hold a key. */
  readonly target: string
}

/** `GET /api/managed-bots/:id/apps`, for the operator in person. */
export interface ManagedBotAppsView {
  readonly apps: readonly ManagedBotApp[]
  readonly projects: readonly string[]
  readonly providers: {
    readonly google: { readonly saved: boolean }
    /** `events`: Composio sends its events to this Overdeck. `reachable`: this Overdeck has a public address for them. */
    readonly composio: { readonly saved: boolean; readonly events: boolean; readonly reachable: boolean }
  }
  readonly hostServers: readonly ManagedBotHostServer[]
  /** Why a server of this computer is not in the list. */
  readonly problems: readonly string[]
  /** False for a bot of another computer, and for an archived one. */
  readonly mayConnect: boolean
}

/** `POST /api/managed-bots/apps/providers`: what the operator has of a service, for all bots of this computer. */
export type ManagedBotAppProviderInput =
  | { readonly provider: "google"; readonly clientId: string; readonly clientSecret: string }
  | { readonly provider: "composio"; readonly apiKey: string }
  /** Tells Composio to send its events here, or to stop. */
  | { readonly provider: "composio"; readonly events: boolean }
  /** Forgets it. The connections that were made with it are signed out. */
  | { readonly provider: "google" | "composio"; readonly remove: true }

/** `POST /api/managed-bots/:id/apps` */
export interface ManagedBotAppInput {
  readonly kind: ManagedBotAppKind
  readonly access: string
  readonly project: string
  readonly operationId: string
}

/** `POST /api/managed-bots/apps/:id/change`. Every change names `version` and `operationId`. */
export type ManagedBotAppChange = { readonly version: number; readonly operationId: string } & (
  /** Starts the sign-in, also again. For `files` it opens the file picker. */
  | { readonly action: "sign-in" }
  /**
   * Looks whether the sign-in is done. `address`: where the browser ended, when that was another computer. `connectedAt`: of the connection when
   * the sign-in began, which tells a sign-in that another tab has finished from any other change.
   */
  | { readonly action: "finish"; readonly address?: string; readonly connectedAt?: string | null }
  | { readonly action: "limits"; readonly limits: ManagedBotAppLimits }
  /** Reads one thing, and answers a count, never what it read. */
  | { readonly action: "test" }
  /** Deletes the sign-in here, and takes every tool of it away. */
  | { readonly action: "disconnect" }
)

/** What starting, signing in and every change answer. */
export interface ManagedBotAppAnswer {
  readonly app: ManagedBotApp
  /** The page of the service for the sign-in; null when there is none to open. */
  readonly url: string | null
  /** What a test found, or what is left to do elsewhere, in one sentence. */
  readonly said: string | null
}
