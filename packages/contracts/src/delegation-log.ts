// The delegation log (PAN-8211): one record for each piece of work that one agent or person hands to another.
import type { CostBasis, DelegationOutcome } from "./agent-directory"
import type { DelegationQueueTicket } from "./delegation-queue"

/**
 * How a delegation ended. `refused` is Overdeck's own answer; `rejected` is the target's. `waits-for-owner` is no end of
 * the work: the machine of somebody else keeps the request until its owner decides, and says nothing more (PAN-8542).
 */
export type DelegationLogOutcome = DelegationOutcome | "refused" | "waits-for-owner"

/** `queued` until Overdeck admits it; only then something is started or sent. */
export type DelegationLogState = "queued" | "running" | "ended"

/** `sent`: asked for here. `received`: a linked machine asked this one. */
export type DelegationDirection = "sent" | "received"

/** Where the work runs: on this computer, on a linked machine, at an external A2A agent, or at the one bot that writes at a vendor (PAN-8213). */
export type DelegationRoute = "local" | "machine" | "a2a" | "owner"

export interface DelegationParty {
  readonly kind: string
  readonly id: string
  /** The name that groups records: a role such as `work`, a model, a machine or an external agent. */
  readonly label: string
}

/** A target that was considered. `reason` says why it was passed over; null for the chosen one. */
export interface DelegationCandidate {
  readonly id: string
  readonly label: string
  readonly reason: string | null
}

/** How the target was found: named by the caller, by required capabilities, or by the configured default. */
export type DelegationSelectionKind = "override" | "matched" | "policy"

/** `by-description`: the caller named the target and required no capability, so nothing was matched. */
export type DelegationMatchRule = "named-target" | "only-match" | "policy-preference" | "playbook-preference" | "lowest-id" | "by-description" | "operator-exception"

/** The decision about a target at the time it was made (PAN-8208). It is kept as it was, whatever the tags or the policy say later. */
export interface DelegationMatch {
  /** Null when no target could get the work. */
  readonly rule: DelegationMatchRule | null
  readonly ruleVersion: number
  /** The version of the fleet policy (PAN-8209); 0 is none. */
  readonly policyVersion: number
  /** The required capabilities, normalized. */
  readonly tags: readonly string[]
  readonly taskType: string | null
  /** Who got the work, by its id in the list of agents. */
  readonly target: { readonly id: string; readonly label: string } | null
  readonly missing: readonly string[]
  /** Null for a reader who may not see what the decision was made from. */
  readonly reason: string | null
  readonly exception: { readonly by: string; readonly at: string; readonly reason: string; readonly missing: readonly string[] } | null
  /** Candidates that the record has no room for. */
  readonly candidatesLeftOut: number
  /** Whose view of the agents it was: an agent or conversation, or null for the operator's. */
  readonly seenBy: string | null
}

/** The fleet policy that a delegation started with (PAN-8209). It stays as it was when the policy changes. */
export interface DelegationPolicyReceipt {
  /** The version of the policy; 0 when there was only the standard one. */
  readonly revision: number
  /** The route: a kind of work, `*`, or null. */
  readonly route: string | null
  /** The names of the house rules in the brief, never their text. */
  readonly rules: readonly string[]
}

/** A change at a vendor that only its owner makes (PAN-8213). It holds no key and no argument of a step. */
export interface DelegationWrite {
  readonly vendor: string
  readonly account: string
  /** The bot that owned the account; null for a reader who may not see it. */
  readonly owner: { readonly id: string; readonly label: string } | null
  /** The revision of the ownership. Another one voids what was allowed under this one. */
  readonly revision: number
}

/** The run of a playbook that a delegation is a step of (PAN-8214). */
export interface DelegationPlaybook {
  readonly id: string
  /** The version that the run keeps, also after an edit of the playbook. */
  readonly revision: number
  readonly run: string
  readonly step: string
}

export interface DelegationSelection {
  readonly kind: DelegationSelectionKind
  readonly rule: string
  readonly ruleVersion: number
  /** What the caller named, for example `model=opus`; null when it named nothing. */
  readonly override: string | null
  readonly candidates: readonly DelegationCandidate[]
  /** The review routing decision behind the caller, as `review-route:<id>` (PAN-7867). */
  readonly routeRef: string | null
  /** Only for work that names a target or requires capabilities (PAN-8208). */
  readonly match?: DelegationMatch
  /** Absent when nothing was started or sent (PAN-8209). */
  readonly policy?: DelegationPolicyReceipt
  /** Only for a change at a vendor that has one owner (PAN-8213). */
  readonly write?: DelegationWrite
  /** The decisions of earlier tries, oldest first. */
  readonly earlier?: ReadonlyArray<{ readonly match: DelegationMatch; readonly candidates: readonly DelegationCandidate[] }>
}

/** What the operator can allow, or allowed, after a named target was refused for a missing capability (PAN-8208). */
export interface DelegationExceptionView {
  /** The name of the target. */
  readonly target: string
  readonly missing: readonly string[]
  /** `allowed` waits for the same request to come again; it is good for one start, until `until`. */
  readonly state: "not-allowed" | "allowed" | "used" | "expired"
  readonly by: string | null
  readonly reason: string | null
  readonly until: string | null
}

/** One delegation, opened. */
export interface DelegationLogDetail {
  readonly record: DelegationLogRecord
  /** The whole task; null when it is not kept. */
  readonly text: string | null
  readonly exception: DelegationExceptionView | null
  /** Whether this reader can allow the exception. */
  readonly mayAllow: boolean
  /** The review route behind the caller, in words. */
  readonly reviewRoute: string | null
}

/**
 * One answer about a delegation, oldest first. `failed` is a request that was admitted and then reached no worker.
 * `waiting`: every place at the target was taken, so it stands in line (PAN-8212), or, with the code
 * `waits-for-approval`, the owner of the other machine has to approve it first (PAN-8542).
 * The others belong to a change at a vendor with one owner (PAN-8213): `asked`, the operator has to decide; `decided`, a
 * person did; `granted`, the owner got the account for one step; `wrote`, how that step ended.
 */
export interface DelegationDecision {
  readonly at: string
  readonly kind: "waiting" | "admitted" | "refused" | "failed" | "canceled" | "asked" | "decided" | "granted" | "wrote"
  readonly code: string | null
  readonly reason: string | null
  /** Who decided, as a role and never as a sign-in. Absent when Overdeck did. */
  readonly by?: "operator"
}

export interface DelegationUsage {
  /** Null when nobody reported tokens. */
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number } | null
  /** Null exactly when `basis` is `unknown`. */
  readonly costUsd: number | null
  readonly basis: CostBasis
  /** An estimate: the same tokens at the prices of the caller's model. Null when a price is missing. */
  readonly callerModelUsd: number | null
}

export interface DelegationLogRecord {
  readonly id: string
  /** Goes up with every change; a cancellation names the revision it saw. */
  readonly revision: number
  readonly direction: DelegationDirection
  readonly route: DelegationRoute
  readonly parentId: string | null
  readonly caller: DelegationParty
  readonly callerModel: string | null
  readonly projectKey: string | null
  readonly issueId: string | null
  readonly target: DelegationParty
  readonly targetModel: string | null
  readonly capabilities: readonly string[]
  readonly selection: DelegationSelection
  readonly playbook: DelegationPlaybook | null
  readonly workerId: string | null
  /** The start of the task without secrets. */
  readonly summary: string
  /** Whether the full task is stored too. */
  readonly hasText: boolean
  readonly state: DelegationLogState
  /** Its place in the line of its target (PAN-8212); null while it is checked or started, and once it is not waiting. */
  readonly queue: DelegationQueueTicket | null
  readonly outcome: DelegationLogOutcome | null
  readonly reason: string | null
  readonly decisions: readonly DelegationDecision[]
  /** 1, and one more for each time the same request came again after a refusal. */
  readonly attempts: number
  readonly requestedAt: string
  readonly startedAt: string | null
  readonly endedAt: string | null
  /** From the start to the end; null while it runs and when it never started. */
  readonly durationMs: number | null
  readonly usage: DelegationUsage
}

/** The most records one export holds, and the most a summary counts; the newest win. */
export const DELEGATION_EXPORT_MAX = 10_000

export interface DelegationLogPage {
  readonly records: readonly DelegationLogRecord[]
  /** The `cursor` of the next page; null on the last one. */
  readonly nextCursor: string | null
}

/** A part of a whole. With `of` 0 there is no rate, which is not the same as a rate of 0. */
export interface DelegationRate {
  readonly count: number
  readonly of: number
}

export interface DelegationOutcomeCounts {
  readonly completed: number
  /** Overdeck or the target said no. */
  readonly refused: number
  /** An error, a timeout, a lost worker or a lost delivery. */
  readonly failed: number
  /** Somebody canceled or stopped it. */
  readonly canceled: number
  /** Waits for an answer, a sign-in or the owner of the other machine. */
  readonly waiting: number
  /** Queued or running. */
  readonly open: number
}

export interface DelegationGroup {
  readonly key: string
  readonly total: number
  readonly outcomes: DelegationOutcomeCounts
  /** Refused, of all that got an answer. */
  readonly refusals: DelegationRate
  /** Failed, of all that were started and came to an end that nobody forced. */
  readonly failures: DelegationRate
  /** `usd` sums the started delegations whose cost is known; null when none is. */
  readonly cost: { readonly usd: number | null; readonly known: number; readonly of: number }
  /** An estimate over the `known` delegations where both amounts exist; null when there is none. */
  readonly estimate: { readonly actualUsd: number; readonly callerModelUsd: number; readonly known: number } | null
}

export interface DelegationPairGroup extends DelegationGroup {
  readonly caller: Omit<DelegationParty, "id">
  readonly target: Omit<DelegationParty, "id">
}

export interface DelegationCapabilityGroup extends DelegationGroup {
  readonly capability: string
}

export interface DelegationLogSummary {
  /** True when the filter matches more than `DELEGATION_EXPORT_MAX`; then only the newest count. */
  readonly truncated: boolean
  readonly overall: DelegationGroup
  /** Most delegations first. */
  readonly pairs: readonly DelegationPairGroup[]
  /** A delegation counts once under each capability it asked for. */
  readonly capabilities: readonly DelegationCapabilityGroup[]
  /** What the time window offers to filter by, whatever project or person is chosen now. */
  readonly callers: readonly DelegationParty[]
  readonly projects: readonly string[]
}

/** `canceled` won against the start. In every other case nothing changed and `record` is how it is now. */
export type DelegationCancelCode = "canceled" | "stale-revision" | "already-running" | "already-ended"

export interface DelegationCancelAnswer {
  readonly code: DelegationCancelCode
  readonly record: DelegationLogRecord
  readonly error?: string
}
