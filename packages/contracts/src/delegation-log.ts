// The delegation log (PAN-8211): one record for each piece of work that one agent or person hands to another.
import type { CostBasis, DelegationOutcome } from "./agent-directory"

/** How a delegation ended. `refused` is Overdeck's own answer; `rejected` is the target's. */
export type DelegationLogOutcome = DelegationOutcome | "refused"

/** `queued` until Overdeck admits it; only then something is started or sent. */
export type DelegationLogState = "queued" | "running" | "ended"

/** `sent`: asked for here. `received`: a linked machine asked this one. */
export type DelegationDirection = "sent" | "received"

/** Where the work runs: on this computer, on a linked machine, or at an external A2A agent. */
export type DelegationRoute = "local" | "machine" | "a2a"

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

export interface DelegationSelection {
  readonly kind: DelegationSelectionKind
  readonly rule: string
  readonly ruleVersion: number
  /** What the caller named, for example `model=opus`; null when it named nothing. */
  readonly override: string | null
  readonly candidates: readonly DelegationCandidate[]
  /** The review routing decision behind the caller, as `review-route:<id>` (PAN-7867). */
  readonly routeRef: string | null
}

/** One answer of Overdeck about a delegation, oldest first. */
export interface DelegationDecision {
  readonly at: string
  readonly kind: "admitted" | "refused" | "canceled"
  readonly code: string | null
  readonly reason: string | null
}

export interface DelegationUsage {
  /** Null when nobody reported tokens. */
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number } | null
  /** Null exactly when `basis` is `unknown`. */
  readonly costUsd: number | null
  readonly basis: CostBasis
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
  readonly playbook: { readonly id: string; readonly step: string | null } | null
  readonly workerId: string | null
  /** The start of the task without secrets. */
  readonly summary: string
  /** Whether the full task is stored too. */
  readonly hasText: boolean
  readonly state: DelegationLogState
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
