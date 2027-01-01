// Agents Directory (PAN-3920). One row per agent-like thing the dashboard can show.
//
// Derived on every read from state files, the pane inventory, conversations and
// transcripts; never stored (D1). `GET /api/agent-directory` answers with an
// `AgentDirectoryResponse`; the dashboard's three-pane Agents Directory renders it.

import { Schema } from "effect"
import { EffortLevelSchema } from "./effort"

export const DirectoryEntryKind = Schema.Literals(["agent", "conversation", "subagent", "external"])
export type DirectoryEntryKind = typeof DirectoryEntryKind.Type

export const DirectoryEntryState = Schema.Literals(["working", "idle", "blocked", "done", "stopped", "unknown"])
export type DirectoryEntryState = typeof DirectoryEntryState.Type

export const DirectoryEntrySource = Schema.Literals([
  "overdeck", // state.json agent (incl. workers)
  "pane", // pane-only (pan spawn)
  "conversation", // overdeck.db conversation row
  "claude-subagent",
  "codex-subagent",
  "registered", // pan worker register / POST /api/workers/register (Phase C)
  "codex-plugin", // Codex-plugin job adapter (Phase C)
  "a2a", // a task sent to a registered external agent (PAN-8205)
])
export type DirectoryEntrySource = typeof DirectoryEntrySource.Type

export const DirectoryTranscriptRef = Schema.Union([
  Schema.Struct({ route: Schema.Literal("agent"), agentId: Schema.String }),
  Schema.Struct({ route: Schema.Literal("agent-subagent"), agentId: Schema.String, subagentId: Schema.String }),
  Schema.Struct({ route: Schema.Literal("conversation"), conversationName: Schema.String }),
  Schema.Struct({
    route: Schema.Literal("conversation-subagent"),
    conversationName: Schema.String,
    subagentId: Schema.String,
  }),
])
export type DirectoryTranscriptRef = typeof DirectoryTranscriptRef.Type

export const DirectoryEntryLocation = Schema.Literals(["local", "remote"])
export type DirectoryEntryLocation = typeof DirectoryEntryLocation.Type

export const DirectoryPauseBy = Schema.Literals(["operator", "scheduler", "machine"])
export type DirectoryPauseBy = typeof DirectoryPauseBy.Type

export const DirectoryPause = Schema.Struct({
  by: DirectoryPauseBy,
  reason: Schema.NullOr(Schema.String),
  since: Schema.NullOr(Schema.String),
})
export type DirectoryPause = typeof DirectoryPause.Type

/** A provider error (billing, usage limit, ...) detected at the end of a transcript (PAN-4222). */
export const DirectoryProviderError = Schema.Struct({
  message: Schema.String,
  at: Schema.String,
})
export type DirectoryProviderError = typeof DirectoryProviderError.Type

/** What an amount rests on: the provider billed it, Overdeck computed it from configured prices, or nobody knows it (PAN-8204). */
export const CostBasis = Schema.Literals(["reported", "estimated", "unknown"])
export type CostBasis = typeof CostBasis.Type

/** What an agent on a custom gateway used, from the cost ledger (PAN-8204). */
export const DirectoryGatewayUsage = Schema.Struct({
  /** Null when no reply reported tokens. `input` includes cached input. */
  tokens: Schema.NullOr(Schema.Struct({ input: Schema.Number, output: Schema.Number })),
  /** Null exactly when `basis` is `unknown`; a billed zero stays zero. */
  costUsd: Schema.NullOr(Schema.Number),
  basis: CostBasis,
})
export type DirectoryGatewayUsage = typeof DirectoryGatewayUsage.Type

/** How a task at an external A2A agent ended (PAN-8205). */
export const DelegationOutcome = Schema.Literals([
  // The agent ended the task.
  "completed", "failed", "rejected", "canceled",
  // The agent waits for an answer, or for a sign-in that only the operator can do.
  "needs-input", "needs-sign-in",
  // The request did not reach the agent, or was refused.
  "not-delivered",
  // It may have reached the agent; no usable answer says so.
  "unknown-delivery",
  // The agent had the task, and Overdeck lost it or gave up.
  "timed-out", "lost", "stopped",
])
export type DelegationOutcome = typeof DelegationOutcome.Type

/** A task at a registered external agent (PAN-8205). What it cost is not known. */
export const DirectoryDelegation = Schema.Struct({
  agent: Schema.String,
  /** Null while the agent has the task. */
  outcome: Schema.NullOr(DelegationOutcome),
  endedAt: Schema.NullOr(Schema.String),
  /** Since when the agent does not answer; Overdeck keeps asking. */
  unreachableSince: Schema.NullOr(Schema.String),
})
export type DirectoryDelegation = typeof DirectoryDelegation.Type

export const DirectoryEntry = Schema.Struct({
  id: Schema.String,
  kind: DirectoryEntryKind,
  label: Schema.String,
  location: DirectoryEntryLocation,
  /** projects.yaml key; `unassigned` when none (D5). */
  projectKey: Schema.String,
  /** Uppercase issue id, e.g. `PAN-3920`. */
  issueId: Schema.NullOr(Schema.String),
  /** The issue's title from the dashboard's tracker cache; null when unknown. */
  issueTitle: Schema.NullOr(Schema.String),
  parentId: Schema.NullOr(Schema.String),
  role: Schema.NullOr(Schema.String),
  /** `unknown` when not known. */
  harness: Schema.String,
  /** `unknown` when not known. */
  model: Schema.String,
  /** The launch effort from state.json, native agents only (PAN-4259). */
  effort: Schema.optional(EffortLevelSchema),
  /** Where `effort` came from (an EffortSource), native agents only. */
  effortSource: Schema.optional(Schema.String),
  state: DirectoryEntryState,
  /** PAN-7057: a tool call has waited for permission since then; blocked entries only. */
  approvalWaitingSince: Schema.optional(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  lastActivityAt: Schema.NullOr(Schema.String),
  costUsd: Schema.NullOr(Schema.Number),
  /** Entries whose model is behind a custom gateway only; `costUsd` then holds the same amount (PAN-8204). */
  gatewayUsage: Schema.optional(DirectoryGatewayUsage),
  source: DirectoryEntrySource,
  /** Entries of source `a2a` only (PAN-8205); they have a report instead of a transcript. */
  delegation: Schema.optional(DirectoryDelegation),
  transcript: Schema.NullOr(DirectoryTranscriptRef),
  /** The pause gate from state.json, native agents only (PAN-4197). */
  pause: Schema.optional(DirectoryPause),
  /** PAN-4223: gauntlet lane facts; conversation entries that are lanes only. */
  lane: Schema.optional(Schema.Struct({
    run: Schema.String,
    key: Schema.String,
    role: Schema.String,
    iteration: Schema.Number,
    reportStatus: Schema.NullOr(Schema.Literals(["done", "blocked", "failed"])),
    /** Critic/verifier: its verdict (or `pending`); builder: the newest critic verdict. */
    verdict: Schema.optional(Schema.NullOr(Schema.String)),
    /** Critic/verifier: the judged builder's legacy conversation id. */
    criticOf: Schema.optional(Schema.Number),
  })),
  /** PAN-4223: the predecessor's legacy conversation id; successors only (links to /conv/<id>). */
  continuesFrom: Schema.optional(Schema.Number),
  /** The id runtime events (agentRuntimeById) are keyed under, when it differs from `id` (PAN-4222). */
  runtimeId: Schema.optional(Schema.String),
  /** A provider error detected at the transcript's end, conversations only (PAN-4222). */
  providerError: Schema.optional(DirectoryProviderError),
  /** The managed bot behind this conversation answers outside callers over A2A (PAN-8206). They never read this conversation. */
  servedOutside: Schema.optional(Schema.Literal(true)),
})
export type DirectoryEntry = typeof DirectoryEntry.Type

/**
 * `window`: live entries plus finished ones active inside `windowHours`.
 * `live` (PAN-4197): what is running or waiting now; `windowHours` is 0.
 */
export const DirectoryScope = Schema.Literals(["window", "live"])
export type DirectoryScope = typeof DirectoryScope.Type

export const AgentDirectoryResponse = Schema.Struct({
  generatedAt: Schema.String,
  windowHours: Schema.Number,
  scope: Schema.optional(DirectoryScope),
  entries: Schema.Array(DirectoryEntry),
})
export type AgentDirectoryResponse = typeof AgentDirectoryResponse.Type

/**
 * What can be asked for work, with its curated capability tags (PAN-8207). A role of this computer, a
 * managed bot (its PAN-8186 record), or a registered external agent.
 */
export const DelegationTargetKind = Schema.Literals(["role", "bot", "a2a"])
export type DelegationTargetKind = typeof DelegationTargetKind.Type

/** Who a tag or a description comes from. `card` and `profile` give descriptions only, never a tag. `assignment` gives `write:<vendor>` only (PAN-8213). */
export const TargetOrigin = Schema.Literals(["operator", "registry", "card", "profile", "assignment"])
export type TargetOrigin = typeof TargetOrigin.Type

export const TargetReachability = Schema.Literals(["reachable", "connecting", "unreachable", "not-linked"])
export type TargetReachability = typeof TargetReachability.Type

export const TargetTag = Schema.Struct({
  tag: Schema.String,
  /** `operator`, `registry` or both; `assignment` alone for `write:<vendor>`. */
  origins: Schema.Array(TargetOrigin),
})
export type TargetTag = typeof TargetTag.Type

/** How many jobs a target does at once, as this Overdeck keeps to it, and how busy it is (PAN-8212). It never says whose jobs they are. */
export const TargetLoad = Schema.Struct({
  /** Null is any number. */
  limit: Schema.NullOr(Schema.Number),
  /** What holds while the operator has chosen no number. */
  standard: Schema.NullOr(Schema.Number),
  isSet: Schema.Boolean,
  /** A job that waits longer ends, and nothing is started. */
  waitMinutes: Schema.Number,
  /** 0 until somebody changed it. */
  revision: Schema.Number,
  active: Schema.Number,
  waiting: Schema.Number,
  /** Since when the first in the line waits. */
  waitingSince: Schema.NullOr(Schema.String),
})
export type TargetLoad = typeof TargetLoad.Type

/** Being listed, being reachable and being granted are three separate facts; a tag changes none of them. */
export const DelegationTarget = Schema.Struct({
  /** `<host>/<target>`; a rename keeps it. */
  id: Schema.String,
  kind: DelegationTargetKind,
  hostId: Schema.String,
  hostLabel: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  /** Null without a description. `card`: the agent says so itself, and nobody checked it. */
  descriptionOrigin: Schema.NullOr(TargetOrigin),
  tags: Schema.Array(TargetTag),
  /** 0 until something was curated. */
  revision: Schema.Number,
  reachability: TargetReachability,
  /** Whether the caller may give it work. */
  grant: Schema.Literals(["granted", "not-granted"]),
  /** Reachable, granted and taking work. */
  selectable: Schema.Boolean,
  /** Why it is not selectable; null when it is. */
  unavailable: Schema.NullOr(Schema.String),
  /** Only for a target whose limit this Overdeck keeps. A bot has its own, where it runs. */
  load: Schema.optional(TargetLoad),
})
export type DelegationTarget = typeof DelegationTarget.Type

/** `GET /api/agent-directory/targets`: only what the caller may see. It never says how many others there are. */
export const DelegationTargetsResponse = Schema.Struct({
  targets: Schema.Array(DelegationTarget),
  /** Whether this caller may edit tags. */
  mayEdit: Schema.Boolean,
})
export type DelegationTargetsResponse = typeof DelegationTargetsResponse.Type

export interface TargetFilter {
  /** Normalized tags; the target has all of them. */
  capabilities?: readonly string[]
  /** The id or the name of a computer or host. */
  host?: string
  /** Only what the caller can give work now. */
  available?: boolean
}

/** One rule for the page, `pan agents list` and `list_agents`, so that a filter always finds the same targets. */
export function matchesTarget(target: DelegationTarget, { capabilities = [], host = "", available = false }: TargetFilter): boolean {
  const wanted = host.trim().toLowerCase()
  return capabilities.every((tag) => target.tags.some((has) => has.tag === tag))
    && (wanted === "" || target.hostId.toLowerCase() === wanted || target.hostLabel.toLowerCase() === wanted)
    && (!available || target.selectable)
}

/** The computers and hosts of these targets, `[id, name]` by name. Each id finds with `matchesTarget` the targets of that host only. */
export function targetHosts(targets: readonly DelegationTarget[]): Array<[id: string, label: string]> {
  return [...new Map(targets.map(({ hostId, hostLabel }) => [hostId, hostLabel]))].sort(([, a], [, b]) => a.localeCompare(b))
}

/** What one origin says about a target. */
export const TargetValues = Schema.Struct({
  tags: Schema.Array(Schema.String),
  description: Schema.NullOr(Schema.String),
})
export type TargetValues = typeof TargetValues.Type

/** One change of a target. Changes are never edited or deleted. */
export const TargetChange = Schema.Struct({
  at: Schema.String,
  revision: Schema.Number,
  origin: TargetOrigin,
  author: Schema.Struct({ kind: Schema.Literals(["operator", "registry", "agent"]), id: Schema.String, label: Schema.String }),
  before: TargetValues,
  after: TargetValues,
})
export type TargetChange = typeof TargetChange.Type

/** What a key can do at its vendor. `read`: the vendor itself refuses every write with it. */
export const VendorAccess = Schema.Literals(["read", "write"])
export type VendorAccess = typeof VendorAccess.Type

/** `draining`: nobody writes until the writes of the old owner have ended. `free`: nobody owns it, and no rule holds. */
export const VendorOwnerState = Schema.Literals(["active", "draining", "free"])
export type VendorOwnerState = typeof VendorOwnerState.Type

export const VendorOwnerParty = Schema.Struct({ id: Schema.String, name: Schema.String })
export type VendorOwnerParty = typeof VendorOwnerParty.Type

/** The one agent that writes at a vendor for an account, whatever the project (PAN-8213). It never holds a key. */
export const VendorOwnership = Schema.Struct({
  /** The one id of the vendor, as in `write:<vendor>`. */
  vendor: Schema.String,
  label: Schema.String,
  account: Schema.String,
  state: VendorOwnerState,
  /** Goes up with each change. Another revision voids every grant of before. */
  revision: Schema.Number,
  /** While it drains, the old one. */
  owner: Schema.NullOr(VendorOwnerParty),
  next: Schema.NullOr(VendorOwnerParty),
  /** How many connected keys it has. Without one for reading, other agents get none. */
  writeKeys: Schema.Number,
  readKeys: Schema.Number,
  changedAt: Schema.String,
})
export type VendorOwnership = typeof VendorOwnership.Type

/** A connected server with a key, for the operator to say which account it belongs to. */
export const VendorConnection = Schema.Struct({
  projectKey: Schema.String,
  /** The name it has in the project. */
  name: Schema.String,
  host: Schema.String,
  /** Every vendor it can stand for, by its address and by its name. */
  vendors: Schema.Array(Schema.String),
  /** The account that has this key already. */
  account: Schema.NullOr(Schema.Struct({ vendor: Schema.String, account: Schema.String, access: VendorAccess })),
})
export type VendorConnection = typeof VendorConnection.Type

/** Why the owner of an account cannot do a change now. */
export const VendorWriteBlock = Schema.Literals(["paused", "archived", "gone", "other-project"])
export type VendorWriteBlock = typeof VendorWriteBlock.Type

/** A change that somebody asked for and that waits, because the owner cannot do it now (PAN-8213). For the operator only. */
export const VendorWriteRequest = Schema.Struct({
  id: Schema.String,
  /** Goes up with each change; a decision names the one it saw. */
  revision: Schema.Number,
  vendor: Schema.String,
  label: Schema.String,
  account: Schema.String,
  /** Who asked, as their credential named them. */
  requester: Schema.String,
  issueId: Schema.NullOr(Schema.String),
  projectKey: Schema.NullOr(Schema.String),
  /** What they want to have changed, in their words. */
  intent: Schema.String,
  owner: VendorOwnerParty,
  ownerRevision: Schema.Number,
  blocked: VendorWriteBlock,
  /** The operator said to wait for the owner. */
  waiting: Schema.Boolean,
  /** The owner had begun, so nobody else gets it. */
  begun: Schema.Boolean,
  requestedAt: Schema.String,
  /** When nobody has decided by then, it ends. */
  until: Schema.String,
})
export type VendorWriteRequest = typeof VendorWriteRequest.Type

/** `GET /api/agent-directory/vendors`, for the operator only. */
export const VendorOwnersResponse = Schema.Struct({
  ownerships: Schema.Array(VendorOwnership),
  connections: Schema.Array(VendorConnection),
  /** The bots of this computer, which alone can own an account. */
  bots: Schema.Array(VendorOwnerParty),
  /** Changes that wait for a decision, or for their owner. */
  requests: Schema.Array(VendorWriteRequest),
})
export type VendorOwnersResponse = typeof VendorOwnersResponse.Type

export const RegistryIssueCode = Schema.Literals([
  // The row changed nothing, and what was imported for its target before stays.
  "unknown-target", "ambiguous-name", "duplicate-name", "invalid-row", "invalid-tag", "reserved-tag", "tag-collision", "too-many-tags", "invalid-description",
  // Imported, and the operator's own description is the one that shows.
  "description-kept",
  // A row without a name could be about any target, so nothing was taken away.
  "removal-held",
])
export type RegistryIssueCode = typeof RegistryIssueCode.Type

/** Something in a registry that was not taken as it is (PAN-8207). */
export const RegistryIssue = Schema.Struct({
  code: RegistryIssueCode,
  /** The name in the registry; null for a row without one. */
  name: Schema.NullOr(Schema.String),
  message: Schema.String,
})
export type RegistryIssue = typeof RegistryIssue.Type

export const RegistryChange = Schema.Struct({
  targetId: Schema.String,
  /** As the target is called here; its id when it is gone. */
  name: Schema.String,
  before: TargetValues,
  after: TargetValues,
})
export type RegistryChange = typeof RegistryChange.Type

/** What an import would do. `digest` and `version` go back with the import, which refuses when either is out of date. */
export const RegistryPreview = Schema.Struct({
  url: Schema.String,
  digest: Schema.String,
  version: Schema.Number,
  changes: Schema.Array(RegistryChange),
  issues: Schema.Array(RegistryIssue),
})
export type RegistryPreview = typeof RegistryPreview.Type

/** The approved registry. A problem leaves the tags of the last import as they are. */
export const RegistryView = Schema.Struct({
  url: Schema.String,
  approvedAt: Schema.String,
  /** Counts the imports that changed something. */
  revision: Schema.Number,
  importedAt: Schema.String,
  checkedAt: Schema.String,
  nextCheckAt: Schema.String,
  problem: Schema.NullOr(Schema.Struct({ code: Schema.String, message: Schema.String, at: Schema.String })),
  issues: Schema.Array(RegistryIssue),
})
export type RegistryView = typeof RegistryView.Type

/**
 * From where an agent that is served over A2A can be reached (PAN-8206). `loopback`: programs on this
 * computer. `private`: also the local network, at the exact address the operator gave. `public`: also
 * the internet, through Overdeck's own public address.
 */
export const ServedReach = Schema.Literals(["loopback", "private", "public"])
export type ServedReach = typeof ServedReach.Type

/** Somebody outside who may ask one served agent. The credential itself is shown once and never again. */
export const ServedCaller = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** The project the agent may read for this caller. Null unless the operator chose one. */
  project: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  /** The conversation behind the chat it wrote in last, for the operator to read. Null before its first message. */
  conversation: Schema.NullOr(Schema.String),
})
export type ServedCaller = typeof ServedCaller.Type

/** A managed bot that the operator published. Everybody who reaches its card can read `name`, `description` and `skills`. */
export const ServedAgent = Schema.Struct({
  /** Random, and new with every publication, so an address that was copied before stays dead. */
  id: Schema.String,
  botId: Schema.String,
  /** What the bot is called here. The card shows `name`. */
  botName: Schema.String,
  name: Schema.String,
  description: Schema.String,
  /** The published tags that the bot still has. */
  skills: Schema.Array(Schema.String),
  reach: ServedReach,
  endpoint: Schema.String,
  cardUrl: Schema.String,
  createdAt: Schema.String,
  /** Why it answers nobody now; null when it does. */
  unavailable: Schema.NullOr(Schema.String),
  callers: Schema.Array(ServedCaller),
})
export type ServedAgent = typeof ServedAgent.Type

/** A managed bot of this computer that is not published. */
export const ServeCandidate = Schema.Struct({
  botId: Schema.String,
  name: Schema.String,
  /** Its curated tags now: what a card can name. */
  tags: Schema.Array(Schema.String),
})
export type ServeCandidate = typeof ServeCandidate.Type

/** `GET /api/agent-directory/serving`, for the operator only. */
export const ServingView = Schema.Struct({
  served: Schema.Array(ServedAgent),
  candidates: Schema.Array(ServeCandidate),
  /** Projects that each bot may work in, by bot id: what a caller can be given. */
  projects: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** The public addresses of this Overdeck that are switched on. Empty: nothing can be published to the internet. */
  publicOrigins: Schema.Array(Schema.String),
})
export type ServingView = typeof ServingView.Type
