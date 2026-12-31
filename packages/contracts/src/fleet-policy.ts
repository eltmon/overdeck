// The fleet policy (PAN-8209): who gets which kind of work, and the house rules that go along with every delegation.

/** `standard`: part of Overdeck. The others come from the `fleet.yaml` of the operator or of a project. */
export type FleetPolicyOrigin = "standard" | "operator" | "project"

export type FleetPolicyProblemCode =
  | "unreadable" | "syntax" | "unknown-field" | "invalid-value" | "credential"
  | "unknown-tag" | "unknown-agent" | "duplicate-priority" | "ambiguous-rule" | "contradiction" | "weakens-operator"
  /** Warnings. */
  | "uncovered-agent" | "no-effect"

export interface FleetPolicyProblem {
  readonly severity: "error" | "warning"
  readonly code: FleetPolicyProblemCode
  readonly message: string
  /** Null for a warning about an agent that no file names. */
  readonly file: string | null
  /** From 1; null without a file. */
  readonly line: number | null
  readonly column: number | null
  /** The kind of work whose route is wrong. Null when it concerns every delegation. */
  readonly task: string | null
}
