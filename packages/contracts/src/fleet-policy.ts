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

/** An agent in the ownership table. All null: there is one, and the reader may not see which. */
export interface FleetPolicyAgent {
  readonly id: string | null
  readonly name: string | null
  readonly hostLabel: string | null
}

/** One kind of work: what the agent must have, and who gets it by the policy and the tags alone. */
export interface FleetPolicyRow {
  /** `*` is every kind of work that has no route of its own. */
  readonly task: string
  readonly requires: readonly string[]
  /** Null when nobody can get it. */
  readonly specialist: FleetPolicyAgent | null
  /** Who gets it when the ones before cannot, best first. */
  readonly fallback: readonly FleetPolicyAgent[]
  /** Who never gets it, by this route or by `*`. */
  readonly forbidden: readonly FleetPolicyAgent[]
  /** The route has an error, so work of this kind does not start. */
  readonly blocked: boolean
}

/** Who holds the write access to a vendor (`write:<vendor>`). */
export interface FleetPolicyVendor {
  readonly vendor: string
  readonly owners: readonly FleetPolicyAgent[]
}

export interface FleetPolicyRule {
  readonly id: string
  readonly text: string
  readonly origin: FleetPolicyOrigin
  /** Whether an external agent gets it too. */
  readonly external: boolean
}

/** `GET /api/agent-directory/policy`: the table, the rules and what is wrong, from one look at the files and the directory. */
export interface FleetPolicyView {
  /** Null is the policy of the operator, for work without a project of its own. */
  readonly projectKey: string | null
  /** Whose policy the reader can choose. Only the operator can. */
  readonly projects: ReadonlyArray<{ readonly key: string; readonly name: string }>
  /** 0 without a file. Null while an error stops every delegation; `rows` and `rules` are then the last valid ones. */
  readonly revision: number | null
  /** With an error, the version to compare with: the whole policy while `revision` is null, otherwise only the blocked rows. */
  readonly lastValid: { readonly revision: number; readonly checkedAt: string } | null
  readonly rows: readonly FleetPolicyRow[]
  readonly rules: readonly FleetPolicyRule[]
  readonly vendors: readonly FleetPolicyVendor[]
  /** Who takes work and is in no route. */
  readonly uncovered: readonly FleetPolicyAgent[]
  readonly errorCount: number
  /** With paths and names, so only for the operator. Null for everybody else. */
  readonly problems: readonly FleetPolicyProblem[] | null
  /** Where the files are or would be, for the operator. */
  readonly files: { readonly operator: string; readonly project: string | null } | null
}
