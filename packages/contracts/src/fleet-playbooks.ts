// Playbooks (PAN-8214): a job in several steps, each for whoever has the capabilities that the step needs.

export type PlaybookValueType = "text" | "link" | "number" | "boolean" | "choice" | "file"

/** What an input or a piece of evidence can be. */
export type PlaybookValue = string | number | boolean

/** An input of a playbook, or something that the agent of a step has to hand over. */
export interface PlaybookField {
  readonly name: string
  readonly type: PlaybookValueType
  /** For `choice`: what it can be. Empty for the others. */
  readonly options: readonly string[]
  readonly optional: boolean
  readonly about: string | null
}

/** One comparison of one piece of evidence with fixed values. There are no expressions. */
export interface PlaybookCondition {
  readonly evidence: string
  /** It is one of these. Null when the condition has limits instead. */
  readonly oneOf: readonly PlaybookValue[] | null
  readonly atLeast: number | null
  readonly atMost: number | null
  /** What to say when it decides. */
  readonly say: string | null
}

export interface PlaybookStep {
  readonly id: string
  /** The kind of work, for the route of the fleet policy. */
  readonly taskType: string | null
  /** Tags that the agent has; `write:<vendor>` is a change that only the owner of the vendor makes. */
  readonly requires: readonly string[]
  /** The id of an agent that gets the step when the policy finds several equally good. */
  readonly prefer: string | null
  readonly task: string
  /** What the agent gets: an input by its name, or the evidence of an earlier step as `step.evidence`. */
  readonly uses: readonly string[]
  readonly evidence: readonly PlaybookField[]
  /** All of them must be true. */
  readonly success: readonly PlaybookCondition[]
  /** One of them ends the run. */
  readonly stop: readonly PlaybookCondition[]
  /** One of them asks the operator before the run goes on. */
  readonly escalate: readonly PlaybookCondition[]
  /** The operator approves before the step starts. Always so for a change at a vendor. */
  readonly approval: boolean
}

/** A playbook in its one normal form, wherever it came from. */
export interface PlaybookDefinition {
  readonly id: string
  readonly title: string
  /** The kinds of work that choose it. */
  readonly match: readonly string[]
  readonly inputs: readonly PlaybookField[]
  readonly steps: readonly PlaybookStep[]
  readonly output: { readonly title: string; readonly evidence: readonly string[] }
}

/** Where a playbook was read. */
export interface PlaybookOrigin {
  readonly kind: "operator" | "project" | "pack"
  readonly file: string
  readonly projectKey: string | null
  readonly pack: { readonly id: string; readonly url: string; readonly commit: string } | null
}

export type PlaybookProblemCode =
  | "unreadable" | "syntax" | "unknown-field" | "invalid-value" | "credential" | "duplicate-id"
  | "unknown-reference" | "future-reference" | "cycle"
  /** Text that looks like a program, a field that would give a right, and a result that would decide one. */
  | "expression" | "grants-access" | "untrusted-grant"
  /** What the agents and the policy of now say. */
  | "unknown-capability" | "no-agent" | "no-grant" | "unknown-agent" | "policy-conflict" | "policy-invalid"
  /** A warning. */
  | "shared-match"

export interface PlaybookProblem {
  readonly severity: "error" | "warning"
  readonly code: PlaybookProblemCode
  readonly message: string
  /** Null for a version that is no longer a file. */
  readonly file: string | null
  /** From 1; null without a file. */
  readonly line: number | null
  readonly column: number | null
  /** Null when the file does not say which playbook it is. */
  readonly playbook: string | null
  readonly step: string | null
  /** The capability that is missing. */
  readonly tag: string | null
}
