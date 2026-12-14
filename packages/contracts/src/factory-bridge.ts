/**
 * Delegation commands (PAN-6506): the provider-neutral boundary between a signed provider event and
 * what a machine runs. The connect Worker verifies, authorizes and seals the provider body
 * (PAN-6140); the machine opens it and calls decodeDelegation (PAN-6146), which reads the body
 * through a per-provider adapter. Identity (provider, installation, actor) and capabilities stay
 * separate from the project tracker: a command's subject names a tracker issue, which can live in a
 * different tool than the one that sent the request.
 *
 * Consumers: the machine-side intake (PAN-6146) decodes and executes commands; Slack's connect
 * Worker route (PAN-6141) emits envelope v2 for Slack events.
 *
 * Runtime-dependency-free: the connect Worker imports contract files by relative path, so this file
 * imports nothing but ./tracker-issue-ref, and never the effect package, Node APIs or the connect
 * frames module (which imports DelegationProvider from here instead).
 */

/** Version of the DelegationCommand shape (`v` field). */
export const DELEGATION_COMMAND_VERSION = 1
export const DELEGATION_PROVIDERS = ["linear", "slack"] as const
export type DelegationProvider = (typeof DELEGATION_PROVIDERS)[number]
export const DELEGATION_ACTIONS = ["start", "stop", "steer", "answer", "progress"] as const
export type DelegationAction = (typeof DELEGATION_ACTIONS)[number]
/** `progress` is outbound only: the machine builds it; no provider event decodes to it. */
export type InboundDelegationAction = Exclude<DelegationAction, "progress">
/** Same value as INTEGRATION_BODY_MAX_BYTES in the connect contract (tested). */
export const DELEGATION_BODY_MAX_CHARS = 262_144
/** 2 × INTEGRATION_HOLD_MS: a held event is re-sent for 24 h, so a key is kept for 48 h (tested). */
export const DELEGATION_DEDUPE_MS = 172_800_000

/** Mirrors TrackerType in src/lib/tracker/interface.ts (contracts cannot import src/lib). */
export type DelegationSubjectTracker = "linear" | "github" | "gitlab" | "rally" | "jira"
/** The tracker issue a command is about; independent of the provider that sent it. */
export interface DelegationSubject {
  readonly tracker: DelegationSubjectTracker
  readonly ref: string
  readonly url: string | null
}
/** Where the machine posts replies and progress for a command. */
export type DelegationReplyAddress =
  | { readonly kind: "linear-agent-session"; readonly sessionId: string }
  | { readonly kind: "slack-thread"; readonly channel: string; readonly threadTs: string }
/** Per-action opt-in. Absent or false means unavailable (FR-1). */
export type DelegationCapabilities = { readonly [A in InboundDelegationAction]?: boolean }

/** What the machine knows about the installation it opened the envelope for. */
export interface DelegationInstall {
  readonly provider: DelegationProvider
  readonly installationId: string
  /** Absent or false means unavailable (FR-1). */
  readonly capabilities?: DelegationCapabilities
  /** The Overdeck project this installation maps to, when one is configured; else null. */
  readonly project?: string | null
  /** When present, only these provider user ids may act (D-8). */
  readonly allowedActorIds?: readonly string[]
}

interface DelegationCommandBase {
  readonly v: 1
  readonly provider: DelegationProvider
  readonly installationId: string
  /** id = provider event id; deliveryId = the envelope eventId (Worker UUID). */
  readonly event: { readonly id: string; readonly deliveryId: string; readonly receivedAt: number }
  readonly actorId: string
  readonly project: string | null
  readonly subject: DelegationSubject | null
  readonly sessionId: string | null
  readonly replyTo: DelegationReplyAddress
}
export type DelegationCommand =
  | (DelegationCommandBase & { readonly action: "start" })
  | (DelegationCommandBase & { readonly action: "stop" })
  | (DelegationCommandBase & { readonly action: "steer"; readonly text: string })
  | (DelegationCommandBase & { readonly action: "answer"; readonly text: string })
  | (DelegationCommandBase & {
      readonly action: "progress"
      readonly state: "working" | "question" | "pull-request" | "done" | "failed"
      readonly text: string
      readonly url: string | null
    })

/** Version 2 of the sealed integration-event plaintext, for every provider (Linear keeps v1). */
export interface DelegationEnvelopeV2 {
  readonly v: 2
  readonly eventId: string
  readonly provider: DelegationProvider
  readonly installationId: string
  /** Unix milliseconds. */
  readonly receivedAt: number
  readonly actorId: string
  /** The verified webhook body, unchanged (UTF-8 JSON text). */
  readonly body: string
}

export type DelegationRejectionCode =
  | "unsupported_version"
  | "malformed"
  | "unknown_provider"
  | "cross_install"
  | "spoofed_actor"
  | "actor_not_allowed"
  | "unrecognized_event"
export type DelegationDecodeResult =
  | { readonly ok: true; readonly command: DelegationCommand; readonly disposition: "run" | "dashboard" }
  | { readonly ok: false; readonly code: DelegationRejectionCode; readonly deliveryId: string | null }

/** One ledger audit record: ids and outcomes only, never a body, text or token. */
export interface DelegationAuditEntry {
  readonly at: number
  readonly key: string | null
  readonly deliveryId: string | null
  readonly outcome: "run" | "dashboard" | "duplicate" | "rejected"
  readonly code: DelegationRejectionCode | null
}
/** Dedupe-and-audit record: `seen` maps a delegation key to the time it first ran. */
export interface DelegationLedger {
  readonly seen: Readonly<Record<string, number>>
  readonly audit: readonly DelegationAuditEntry[]
}
export type DelegationEffect =
  | { readonly kind: "run"; readonly command: DelegationCommand }
  | { readonly kind: "dashboard"; readonly command: DelegationCommand }

export const EMPTY_DELEGATION_LEDGER: DelegationLedger = { seen: {}, audit: [] }

/** Capabilities default to unavailable: only an explicit `true` makes an action available. */
export function capabilityOf(install: DelegationInstall, action: InboundDelegationAction): "available" | "unavailable" {
  return install.capabilities?.[action] === true ? "available" : "unavailable"
}
