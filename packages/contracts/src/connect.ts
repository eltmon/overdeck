// Directory protocol (PAN-2356, Anywhere W-LINK5 / W-LINK8 / directory inbox): the frames a machine
// exchanges with its account's directory Durable Object at `wss://connect.overdeck.ai/v1/directory`,
// plus the constants and user-facing strings both sides share. PAN-4823 W-CON1 adds the phone app's
// client role (`ClientToDirectoryFrame` / `DirectoryToClientFrame`) and the sealed `push` /
// `push-result` frames; the directory serves them from W-CON2 (client role) and W-CON3 (push).
// `PhonePushPayload` is the plaintext a machine seals into `push` (PAN-4843). PAN-4839 adds the
// counts-only Live Activity: `push-activity` (machine) and `activity-register` / `activity-unregister` (phone).
// PAN-6140 adds the integration intake frames (integration-*) for provider apps such as Linear.
//
// Runtime-import-free (like sharing.ts): the connect Worker imports this file by relative path, so it
// may only `import type`. The dashboard's `GET /api/directory` view schemas live in connect-view.ts.
//
// All frames are JSON text frames. Besides them, the machine sends the text `ping` every 30 s and the
// directory answers `pong`; a socket with no `pong` for 75 s is closed and reconnected.

import type { DelegationProvider } from "./factory-bridge"
import type { IceServer, SignalData } from "./sharing"

export const CONNECT_PROTOCOL_VERSION = 1
export type ConnectProtocolVersion = typeof CONNECT_PROTOCOL_VERSION

/** Relay allowance per account per UTC calendar month (OD-3): 50 GB. */
export const RELAY_MONTHLY_CAP_BYTES = 50_000_000_000
/** Largest webhook body the directory inbox accepts (D-2356-14). */
export const INBOX_BODY_MAX_BYTES = 262_144
/** How long the inbox holds a sealed event before it expires (D-2356-18). */
export const INBOX_HOLD_MS = 86_400_000
/** How long an approval request stays live (D-2356-9). */
export const APPROVAL_TTL_MS = 600_000
/**
 * Phones (directory clients) one account may register. The cap bounds abuse; the plan gives no
 * reason for the number 5 (PAN-4823 D-2, NFR-3). Clients never count as machines.
 */
export const CLIENT_LIMIT = 5
/** PAN-4927 D-18: connectors are counted apart from phones. */
export const CONNECTOR_LIMIT = 10
/** Pushes the directory forwards per account per minute (PAN-4823 D-9). */
export const PUSH_RATE_PER_MINUTE = 30
/**
 * Longest `sealed` field of a `push` frame, in base64 characters. It keeps the APNs and FCM bodies
 * well under their 4 KB limits.
 */
export const PUSH_SEALED_MAX_CHARS = 3_072
/**
 * Largest plaintext a machine may seal into one push: `crypto_box_seal` adds 48 bytes and base64
 * grows by 4/3, so 2,256 bytes seal to exactly `PUSH_SEALED_MAX_CHARS` characters.
 */
export const PUSH_PLAINTEXT_MAX_BYTES = 2_256
/** A prefs box in `prefs-store` / `prefs-event`, base64 characters (PAN-5022 D-10). */
export const PREFS_BOX_MAX_CHARS = 2_048
/** `prefs-store` frames per account per UTC minute (PAN-5022 D-10). */
export const PREFS_STORE_RATE_PER_MINUTE = 60
/** A row the directory holds for one machine, listed in `welcome-client` (PAN-5022 D-8). */
export interface PrefsHeld {
  readonly environmentId: string
  readonly revision: number
}
/** Why the directory refused a `prefs-store` (PAN-5022 D-10). */
export type PrefsStoreError = "unknown_machine" | "rate_limited" | "not_a_phone"
/** Live Activity (PAN-4839, OD-1): the most either count may be. */
export const ACTIVITY_COUNT_MAX = 9_999
/** A machine's report counts toward a phone's card this long; also the APNs `stale-date` offset. */
export const ACTIVITY_STALE_MS = 600_000
/** The directory re-pushes unchanged counts at most this often, so the stale date moves ahead. */
export const ACTIVITY_REFRESH_MS = 240_000
/** Live Activity pushes per account per minute, counted apart from alert pushes (NFR-1). */
export const ACTIVITY_PUSH_RATE_PER_MINUTE = 60
/** PAN-6140/PAN-6506: providers of the integration intake, from the delegation contract. The Worker serves Linear (PAN-6140), Slack (PAN-6141) and Jira sign-in (PAN-6924). */
export type IntegrationProvider = DelegationProvider
/** How long a held integration event waits for its machine (D-6140-8). */
export const INTEGRATION_HOLD_MS = 86_400_000
/** Held integration events per account, and their sealed bytes (D-6140-8). */
export const INTEGRATION_MAX_PENDING = 500
export const INTEGRATION_MAX_SEALED_BYTES = 33_554_432
/** Largest provider webhook body the intake accepts. */
export const INTEGRATION_BODY_MAX_BYTES = 262_144
/** Allowlisted users per install, besides the installer (D-6140-12). */
export const INTEGRATION_ALLOWLIST_MAX = 200
export type IntegrationInstallStatus = "active" | "reconnect"
export interface IntegrationUser { readonly id: string; readonly name: string }
export interface IntegrationInstallView {
  readonly provider: IntegrationProvider
  readonly workspaceId: string
  readonly workspaceName: string
  readonly environmentId: string
  readonly status: IntegrationInstallStatus
  /** Unix milliseconds. */
  readonly installedAt: number
  readonly installer: IntegrationUser
  readonly allowlist: readonly IntegrationUser[]
  /** PAN-6924: the Jira Cloud site of a `jira` install; `workspaceId` there is an opaque key. A Jira view without it is unusable. */
  readonly jira?: { readonly site: string; readonly cloudId: string }
  /** PAN-7697: unix ms when overdeck.ai deletes a `reconnect` install unless somebody signs in again. Absent otherwise, and from an older directory. */
  readonly deletesAt?: number
}
/**
 * PAN-7717: the limits of a Google Chat message a machine asks the Worker to post. `messageBytes` counts Google's whole
 * request body. `uploadPieceBytes` is what one `upload` call brings (PAN-8250), and how the Worker stores a file.
 */
export const INTEGRATION_CHAT_LIMITS = {
  textChars: 32_000, titleChars: 200, buttons: 50, labelChars: 100, valueChars: 256, messageBytes: 32_000,
  uploadPieceBytes: 262_144,
} as const
export interface IntegrationChatCard {
  readonly title: string
  /** Plain text; line breaks only here. */
  readonly text: string
  readonly buttons: readonly { readonly label: string; readonly value: string }[]
  /** One text field; needs at least one button. */
  readonly input: { readonly label: string } | null
}
/** `text` is Markdown. */
export type IntegrationChatMessage =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "card"; readonly card: IntegrationChatCard }
/** PAN-8250: one uploaded file, without text; the space gets a card with a link to it (PAN-8329). `ticket` is the one that the last `upload` answer brought. */
export interface IntegrationChatFile { readonly kind: "file"; readonly ticket: string }
/**
 * PAN-7717: what a machine may ask the Worker to do in Google Chat. Ids are bare, as in
 * `GoogleChatInbound`: `AAAA`, not `spaces/AAAA`. `postId` names one message of this connection: keep it
 * for a retry, which then posts nothing twice, and for an update or a delete. `viewer` is a private message's only reader.
 */
export type IntegrationChatCall =
  | {
    readonly op: "post"
    readonly postId: string
    readonly space: string
    readonly thread: string | null
    readonly viewer: string | null
    readonly message: IntegrationChatMessage | IntegrationChatFile
  }
  | { readonly op: "update"; readonly postId: string; readonly space: string; readonly message: IntegrationChatMessage }
  /** PAN-8484. A Worker from before it answers with an error, or not at all. */
  | { readonly op: "delete"; readonly postId: string; readonly space: string }
  | { readonly op: "people"; readonly space: string; readonly page: string | null }
  /** PAN-8485: 👀 (`seen`) or 👍 (`started`) on a message of a person. A Worker from before PAN-8485 gives no answer, and the connection stays open. */
  | { readonly op: "react"; readonly space: string; readonly message: string; readonly mark: "seen" | "started" }
  | { readonly op: "spaces" }
  | { readonly op: "direct"; readonly person: string }
  /** PAN-7891: one piece of a message's file. `ticket` is its `ChatFileRef.ref`; `offset` a multiple of CHAT_FILE_LIMITS.pieceBytes. */
  | { readonly op: "file"; readonly space: string; readonly ticket: string; readonly offset: number }
  /**
   * PAN-8250: one piece of a file for `space`. `offset` is a multiple of `uploadPieceBytes`, and every piece but the last
   * is that long. `ticket` is null at offset 0, and otherwise the one of the answer before.
   */
  | {
    readonly op: "upload"
    readonly space: string
    readonly name: string
    /** The whole file's. */
    readonly size: number
    readonly offset: number
    readonly ticket: string | null
    /** The piece in base64. */
    readonly data: string
  }
export interface IntegrationChatSpace { readonly space: string; readonly name: string | null; readonly direct: boolean }
export type IntegrationChatAnswer =
  | { readonly op: "post"; readonly thread: string | null }
  | { readonly op: "update" }
  | { readonly op: "delete" }
  | { readonly op: "people"; readonly people: readonly IntegrationUser[]; readonly nextPage: string | null }
  | { readonly op: "react" }
  | { readonly op: "spaces"; readonly spaces: readonly IntegrationChatSpace[] }
  /** `space` is null when this person has no direct messages with the app. */
  | { readonly op: "direct"; readonly space: string | null }
  /** `size` is the whole file's; `data` is the piece in base64, empty when the file is above CHAT_FILE_LIMITS.fileBytes. */
  | { readonly op: "file"; readonly size: number; readonly data: string }
  /** With `done` the ticket is for a post with an `IntegrationChatFile`, and otherwise for the next piece. */
  | { readonly op: "upload"; readonly ticket: string; readonly done: boolean }
/**
 * `too_many_files`: the connection has as many files online as it may have; each ends after 7 days (PAN-8329).
 * `files_refused`: only from a Worker before PAN-8329, which gave the file to Google and heard a no.
 */
export type IntegrationChatError = "try_later" | "unknown_space" | "not_allowed" | "unknown_message" | "refused" | "files_refused" | "too_many_files"
/** The outcome of one call. `retryAfterSeconds` is a number for `try_later` and null for every other error. */
export type IntegrationChatResult =
  | { readonly ok: true; readonly answer: IntegrationChatAnswer }
  | { readonly ok: false; readonly error: IntegrationChatError; readonly retryAfterSeconds: number | null }
/** Plaintext sealed into `integration-event` (D-6140-6). */
export interface IntegrationEventEnvelope {
  readonly v: 1
  readonly eventId: string
  readonly provider: IntegrationProvider
  readonly workspaceId: string
  /** Unix milliseconds. */
  readonly receivedAt: number
  /** "created" or "prompted" for Linear AgentSessionEvent. */
  readonly kind: "created" | "prompted"
  readonly sessionId: string
  /** The authorized Linear user (creatorId or agentActivity.userId). */
  readonly actorId: string
  /** The verified webhook body, unchanged (UTF-8 JSON text). */
  readonly body: string
}
/** Plaintext sealed into `integration-token-result` (D-6140-11). */
export interface IntegrationTokenPayload {
  readonly accessToken: string
  /** Unix milliseconds. */
  readonly expiresAt: number
  readonly appUserId: string
}
/** The whole content of the Live Activity (OD-1): two counts and nothing else. */
export interface LiveActivityCounts { readonly needsYou: number; readonly running: number }

/** Where the plans are: the Billing heading of the account page (PAN-8156 FR-8). Not for a text the phone app shows (D-10). */
export const PLANS_PAGE = "account.overdeck.ai/account#plans"
export const FREE_MACHINE_LIMIT_MESSAGE = `The free account includes 3 machines. Remove one, or see the plans: ${PLANS_PAGE}`
export const NO_DIRECT_PATH_MESSAGE = `No direct path; install Tailscale or use the relay plan: ${PLANS_PAGE}`
export const RELAY_PLAN_MESSAGE = `The relay needs the relay plan: ${PLANS_PAGE}`
export const INBOX_PLAN_MESSAGE = `the inbox needs the Anywhere plan: ${PLANS_PAGE}`
export const RELAY_CAP_MESSAGE = "Relay allowance used; install Tailscale or add 50 GB"
export const CLIENT_LIMIT_MESSAGE = "This account already has 5 phones. Sign out in the app on one of them, or revoke one on your account page: account.overdeck.ai/account"
export const CONNECTOR_LIMIT_MESSAGE = "This account already has 10 Overdeck connectors. Revoke one on your account page: account.overdeck.ai/account"

/** WebSocket close codes the directory uses. */
export const CONNECT_CLOSE_CODES = {
  unauthorized: 4001,
  grantExpired: 4003,
  machineLimit: 4009,
  unsupportedProtocol: 4010,
  /** Replaced by a newer socket for the same machine. */
  replaced: 4011,
  forgotten: 4012,
  /** A sixth phone or an eleventh connector on one account (PAN-4823 D-2, PAN-4927 D-18). */
  clientLimit: 4013,
} as const
export type ConnectCloseCode = (typeof CONNECT_CLOSE_CODES)[keyof typeof CONNECT_CLOSE_CODES]

/** Account plan as the directory sees it: `Entitlement.plan`, with `anywhere` split by the relay add-on (PAN-4294). */
export type ConnectPlan = "free" | "tester" | "anywhere" | "anywhere_relay"
export const CONNECT_PLANS: readonly ConnectPlan[] = ["free", "tester", "anywhere", "anywhere_relay"]
export function isConnectPlan(value: unknown): value is ConnectPlan {
  return typeof value === "string" && (CONNECT_PLANS as readonly string[]).includes(value)
}
export function planAllowsRelay(plan: ConnectPlan | null): boolean {
  return plan === "tester" || plan === "anywhere_relay"
}
export function planAllowsInbox(plan: ConnectPlan | null): boolean {
  return plan !== null && plan !== "free"
}

/**
 * The plan sent to machines and phones in `welcome` / `welcome-client` (PAN-4294 D-13). Released dashboards gate the
 * inbox and relay lines on `plan === "tester"`, so every paid plan is sent as `tester`; the exact plan travels in
 * `tier`. Relay use follows `relayAllowed`, so a wire `tester` never grants the relay by itself.
 */
export type ConnectWirePlan = "free" | "tester"
export function wirePlanOf(plan: ConnectPlan): ConnectWirePlan {
  return plan === "free" ? "free" : "tester"
}

export type ConnectErrorCode =
  | "unauthorized" | "unsupported" | "machine_limit" | "peer_offline"
  | "approval_limit" | "approval_unknown" | "relay_not_allowed" | "relay_cap_reached"
  | "turn_unavailable" | "plan_required" | "bad_frame" | "client_limit"
  | "integration_not_configured" | "unknown_install" | "not_target_machine" | "reconnect_required"
  | "upstream_unavailable" | "allowlist_full" | "unknown_machine"

/** An endpoint a machine advertises; structurally `AdvertisedEndpoint` of machines.ts. */
export interface DirectoryEndpoint { readonly kind: "lan" | "tailnet"; readonly url: string }

/** What the directory knows about one of the account's machines. */
export interface DirectoryMachine {
  readonly environmentId: string
  readonly label: string
  /** X25519 machine public key, 64 lowercase hex. */
  readonly publicKeyHex: string
  /** Five dash-separated groups of four hex characters. */
  readonly fingerprint: string
  readonly online: boolean
  /** ISO-8601 UTC time the machine last had a directory socket open. */
  readonly lastSeenAt: string
  readonly serverVersion: string
  readonly endpoints: readonly DirectoryEndpoint[]
}

export interface RelayStatus {
  /** UTC calendar month, `YYYY-MM`. */
  readonly month: string
  readonly bytesUsed: number
  readonly capBytes: number
  readonly stopped: boolean
}

export type SignalPurpose = "link" | "approval"

/** A phone's platform: the only platforms that can hold a push registration. */
export type PhonePlatform = "ios" | "android"
/** A directory client's platform: a phone, or `node` for an Overdeck connector (PAN-4927 D-18). */
export type ClientPlatform = PhonePlatform | "node"
/** Which APNs host a token belongs to: Debug builds register `sandbox`, Release builds `production`. */
export type ApsEnvironment = "production" | "sandbox"
/** `high` for question, approval and failed; else `normal` (the Web Push rule). */
export type PushUrgency = "high" | "normal"
export type PushResultError = "no_registration" | "rate_limited" | "delivery_failed" | "unknown_client"

/** The plaintext a machine seals into a `push` frame (PAN-4843). UTF-8 JSON, at most PUSH_PLAINTEXT_MAX_BYTES. */
export interface PhonePushPayload {
  readonly v: 1
  /** The sending machine's environment id; the phone opens this machine when the notification is tapped. */
  readonly machine: string
  readonly kind: "question" | "approval" | "finished" | "failed" | "summary" | "test"
  /** The full title (the Web Push `title`), never `publicTitle`: the payload is end-to-end encrypted. */
  readonly title: string
  readonly body: string
  /** Same-origin dashboard path, e.g. `/m?subject=my-conv`. */
  readonly url: string
  /** Dedup and replace key; the phone uses it as the notification thread / tag. */
  readonly tag: string
  readonly issueId: string | null
  /** ISO 8601. */
  readonly ts: string
}

/** Machine → directory. */
export type MachineToDirectoryFrame =
  | {
    readonly type: "hello"
    readonly protocol: ConnectProtocolVersion
    readonly environmentId: string
    /** At most 64 characters. */
    readonly label: string
    readonly publicKeyHex: string
    readonly serverVersion: string
    readonly linkProtocol: number
    /** At most 16. */
    readonly endpoints: readonly DirectoryEndpoint[]
  }
  | { readonly type: "endpoints"; readonly endpoints: readonly DirectoryEndpoint[] }
  /** Removes the sending machine; `environmentId` must be its own (PAN-5888). The account page removes others. */
  | { readonly type: "forget"; readonly environmentId: string }
  /** `requestId` is 32 lowercase hex; `to: null` asks every other machine of the account. */
  | { readonly type: "approval-request"; readonly requestId: string; readonly to: string | null }
  | { readonly type: "approval-cancel"; readonly requestId: string }
  | {
    readonly type: "signal"
    readonly to: string
    /** 32 lowercase hex. */
    readonly session: string
    readonly purpose: SignalPurpose
    readonly relay: boolean
    readonly data: SignalData
  }
  | { readonly type: "ice-servers"; readonly requestId: string; readonly relay: boolean }
  /** Ciphertext bytes since the last report, integer, 0 ≤ bytes ≤ 1e9. */
  | { readonly type: "relay-usage"; readonly bytes: number }
  | { readonly type: "inbox-create"; readonly requestId: string }
  | { readonly type: "inbox-delete"; readonly inboxId: string }
  | { readonly type: "inbox-ack"; readonly eventId: string }
  /** `retryAfterSeconds` is 60–3600. */
  | { readonly type: "inbox-nack"; readonly eventId: string; readonly retryAfterSeconds: number }
  /** A notification sealed to one phone's push key (PAN-4823 D-5). */
  | {
    readonly type: "push"
    /** 32 lowercase hex. */
    readonly requestId: string
    /** The phone's clientId (uuid v4). */
    readonly to: string
    /** `crypto_box_seal` to the phone's push key, base64, at most `PUSH_SEALED_MAX_CHARS`. */
    readonly sealed: string
    readonly urgency: PushUrgency
    /** 32 lowercase hex: the first 32 hex characters of sha256(notification tag). */
    readonly collapseId: string
  }
  /** One machine's counts for one phone's Live Activity (PAN-4839). Integers 0..ACTIVITY_COUNT_MAX; no answer frame. */
  | { readonly type: "push-activity"; readonly to: string; readonly needsYou: number; readonly running: number }
  /**
   * PAN-6140 integration requests. Each `requestId` is 1-64 of `[0-9A-Za-z_-]`; `workspaceId` and user
   * ids likewise; names are 1-128 characters with no control characters.
   */
  | { readonly type: "integration-install-start"; readonly requestId: string; readonly provider: IntegrationProvider }
  | { readonly type: "integration-list"; readonly requestId: string }
  /** At most 50 entries in each of add and remove. */
  | {
    readonly type: "integration-allowlist"
    readonly requestId: string
    readonly provider: IntegrationProvider
    readonly workspaceId: string
    readonly add: readonly IntegrationUser[]
    readonly remove: readonly string[]
  }
  | { readonly type: "integration-token"; readonly requestId: string; readonly provider: IntegrationProvider; readonly workspaceId: string; readonly forceRefresh: boolean }
  /** PAN-7717: one Google Chat call, made by the Worker; only the connection's target machine may ask. */
  | { readonly type: "integration-chat"; readonly requestId: string; readonly provider: IntegrationProvider; readonly workspaceId: string; readonly call: IntegrationChatCall }
  | { readonly type: "integration-uninstall"; readonly requestId: string; readonly provider: IntegrationProvider; readonly workspaceId: string }
  | { readonly type: "integration-ack"; readonly eventId: string }
  /** `retryAfterSeconds` is 60–3600. */
  | { readonly type: "integration-nack"; readonly eventId: string; readonly retryAfterSeconds: number }
  /** PAN-5022: the machine handled the held prefs row `id` (32 lowercase hex) of phone `clientId`; the directory deletes it. */
  | { readonly type: "prefs-ack"; readonly id: string; readonly clientId: string }

/** Directory → machine. */
export type DirectoryToMachineFrame =
  | {
    readonly type: "welcome"
    readonly protocol: ConnectProtocolVersion
    readonly plan: ConnectWirePlan
    /** The exact plan (PAN-4294); absent from directories older than it. */
    readonly tier?: ConnectPlan
    readonly maxMachines: number | null
    readonly relayAllowed: boolean
    readonly inboxAllowed: boolean
    readonly relay: RelayStatus
    readonly machines: readonly DirectoryMachine[]
  }
  /** Sent to every socket on any change. */
  | { readonly type: "directory"; readonly machines: readonly DirectoryMachine[] }
  | {
    readonly type: "approval-request"
    readonly requestId: string
    readonly from: string
    readonly label: string
    readonly fingerprint: string
    readonly publicKeyHex: string
    /** Unix milliseconds. */
    readonly expiresAt: number
  }
  | { readonly type: "approval-cancel"; readonly requestId: string }
  | {
    readonly type: "signal"
    /** Stamped by the directory from the sender's socket, never taken from the frame. */
    readonly from: string
    readonly session: string
    readonly purpose: SignalPurpose
    readonly relay: boolean
    readonly data: SignalData
  }
  | { readonly type: "ice-servers"; readonly requestId: string; readonly iceServers: readonly IceServer[] }
  | ({ readonly type: "relay-status" } & RelayStatus)
  | { readonly type: "inbox-created"; readonly requestId: string; readonly inboxId: string; readonly url: string }
  | {
    readonly type: "inbox-event"
    readonly eventId: string
    readonly inboxId: string
    /** Unix milliseconds. */
    readonly receivedAt: number
    /** Sealed box (`crypto_box_seal`) to the machine key, base64. */
    readonly sealed: string
  }
  /** The answer to one `push`; `no_registration` and `unknown_client` are not operator-facing errors. */
  | { readonly type: "push-result"; readonly requestId: string; readonly ok: true }
  | { readonly type: "push-result"; readonly requestId: string; readonly ok: false; readonly error: PushResultError }
  | { readonly type: "integration-install-url"; readonly requestId: string; readonly url: string; readonly expiresAt: number }
  /** The answer to integration-list, integration-allowlist and integration-uninstall: every install of the account. */
  | { readonly type: "integration-installs"; readonly requestId: string; readonly installs: readonly IntegrationInstallView[] }
  /** `sealed` is IntegrationTokenPayload sealed to the machine key, base64. */
  | { readonly type: "integration-token-result"; readonly requestId: string; readonly sealed: string }
  /** PAN-7717: the answer to `integration-chat`. Trouble on Google's side is an `error` frame, `upstream_unavailable`. */
  | ({ readonly type: "integration-chat-result"; readonly requestId: string } & IntegrationChatResult)
  | {
    readonly type: "integration-event"
    readonly eventId: string
    readonly provider: IntegrationProvider
    readonly workspaceId: string
    readonly receivedAt: number
    /** IntegrationEventEnvelope sealed to the machine key, base64. */
    readonly sealed: string
  }
  /** Sent to every machine of the account when an install is added, removed or changes status. */
  | { readonly type: "integration-changed" }
  /** PAN-5022: a phone's prefs box for this machine (`crypto_box_easy` from its link key, base64); answer `prefs-ack`. */
  | { readonly type: "prefs-event"; readonly id: string; readonly clientId: string; readonly box: string }
  | {
    readonly type: "error"
    readonly code: ConnectErrorCode
    readonly message: string
    readonly requestId?: string
    readonly session?: string
  }

/** Phone (directory client) → directory (PAN-4823 W-CON1). */
export type ClientToDirectoryFrame =
  | {
    readonly type: "hello-client"
    readonly protocol: ConnectProtocolVersion
    /** uuid v4, generated once per app install. */
    readonly clientId: string
    /** At most 64 characters. */
    readonly label: string
    /**
     * The phone's install-level X25519 public key: its push public key (PAN-4837 C-2), 64 lowercase
     * hex. Link keys are per machine. A `node` client (connector) sends its install key here, not a
     * push key.
     */
    readonly publicKeyHex: string
    /** At most 32 characters. */
    readonly appVersion: string
    readonly platform: ClientPlatform
  }
  /** Same shape as the machine's `signal`, but a phone only ever opens link channels. */
  | {
    readonly type: "signal"
    /** The machine's environment id. */
    readonly to: string
    /** 32 lowercase hex. */
    readonly session: string
    readonly purpose: "link"
    readonly relay: boolean
    readonly data: SignalData
  }
  | Extract<MachineToDirectoryFrame, { type: "ice-servers" | "relay-usage" }>
  /** `token` is at most 4096 characters; `apsEnvironment` is sent by iOS only. */
  | { readonly type: "push-register"; readonly platform: PhonePlatform; readonly token: string; readonly apsEnvironment?: ApsEnvironment }
  | { readonly type: "push-unregister" }
  /** An activity push token (iOS only); same token rule as `push-register`. iOS without `apsEnvironment` is production. */
  | { readonly type: "activity-register"; readonly token: string; readonly apsEnvironment?: ApsEnvironment }
  | { readonly type: "activity-unregister" }
  | { readonly type: "forget-client" }
  /**
   * PAN-5022: hold a prefs box for machine `to` (an environment id). `requestId` is 32 lowercase hex and becomes
   * the row id; `revision` is a safe integer ≥ 1; `box` is base64, at most `PREFS_BOX_MAX_CHARS`.
   */
  | { readonly type: "prefs-store"; readonly requestId: string; readonly to: string; readonly revision: number; readonly box: string }

/** Directory → phone. Clients reuse the machine frames below; they never get approvals or inbox frames. */
export type DirectoryToClientFrame =
  | {
    readonly type: "welcome-client"
    readonly protocol: ConnectProtocolVersion
    readonly plan: ConnectWirePlan
    /** The exact plan (PAN-4294); absent from directories older than it. */
    readonly tier?: ConnectPlan
    readonly relayAllowed: boolean
    readonly machines: readonly DirectoryMachine[]
    /** PAN-5022: every prefs row the directory holds for this phone; absent from directories older than PAN-5022. */
    readonly prefsHeld?: readonly PrefsHeld[]
  }
  | Extract<DirectoryToMachineFrame, { type: "directory" | "signal" | "ice-servers" | "relay-status" | "error" }>
  /** PAN-5022: the answer to one `prefs-store`. */
  | { readonly type: "prefs-stored"; readonly requestId: string; readonly ok: true }
  | { readonly type: "prefs-stored"; readonly requestId: string; readonly ok: false; readonly error: PrefsStoreError }
  /** PAN-5022: machine `from` acknowledged the held row at `revision`. */
  | { readonly type: "prefs-applied"; readonly from: string; readonly revision: number }
