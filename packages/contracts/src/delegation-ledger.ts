/**
 * The record of the delegation commands that came in (PAN-6506): each event runs at most once, and every
 * decision is kept with ids and outcomes only. `applyDelegation` in ./factory-bridge writes it.
 *
 * Imports nothing: the connect Worker reads contract files by relative path.
 */

export type DelegationRejectionCode =
  | "unsupported_version"
  | "malformed"
  | "unknown_provider"
  | "cross_install"
  | "spoofed_actor"
  | "actor_not_allowed"
  | "unrecognized_event"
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
export const EMPTY_DELEGATION_LEDGER: DelegationLedger = { seen: {}, audit: [] }
