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

/**
 * `waiting`: the operator has to decide. `stopped`: something was not as the playbook demands; it can be tried again from that step.
 * A run keeps the version of the playbook that it started with.
 */
export type PlaybookRunState = "running" | "waiting" | "done" | "stopped" | "canceled"

/** `asking`: the operator decides, before the step starts or after its evidence came. */
export type PlaybookStepState = "pending" | "asking" | "starting" | "working" | "accepted" | "stopped"

export interface PlaybookRunStep {
  readonly id: string
  readonly state: PlaybookStepState
  /** From 1; it goes up with each new try. */
  readonly attempt: number
  /** Who got it. Null before the start, and for a reader who may not know who owns a vendor. */
  readonly agent: { readonly id: string; readonly name: string } | null
  readonly workerId: string | null
  /** Its row in the delegation log. */
  readonly delegationId: string | null
  /** What was handed over and has the right form. It counts for later steps once the step is `accepted`. */
  readonly evidence: Readonly<Record<string, PlaybookValue>>
  readonly startedAt: string | null
  readonly endedAt: string | null
}

/** What the operator has to decide. */
export interface PlaybookQuestion {
  readonly step: string
  /** `start`: may the step begin? `go-on`: is its result good enough? */
  readonly kind: "start" | "go-on"
  readonly text: string
  /** Names exactly this question. An answer with another one does not count. */
  readonly digest: string
}

export interface PlaybookDecision {
  readonly step: string
  readonly kind: PlaybookQuestion["kind"]
  readonly text: string
  readonly answer: "yes" | "no"
  /** Who decided, as a role and never as a sign-in. */
  readonly by: "operator"
  readonly at: string
}

export interface PlaybookStop {
  readonly step: string
  readonly code: string
  readonly reason: string
  /** Each condition that was not met, in words. */
  readonly unmet: readonly string[]
}

export interface PlaybookResult {
  readonly title: string
  /** What the output of the playbook names, as `step.evidence`. */
  readonly evidence: ReadonlyArray<{ readonly name: string; readonly value: PlaybookValue; /** For a file: whose report has it. */ readonly workerId: string | null }>
  /** What nobody has decided, or what was accepted with a known fault. */
  readonly unresolved: readonly string[]
}

/** One run, as whoever asked for it and the operator see it. */
export interface PlaybookRun {
  readonly id: string
  /** Goes up with every change. */
  readonly revision: number
  readonly playbook: { readonly id: string; readonly title: string; readonly revision: number; readonly from: string }
  readonly issueId: string
  readonly projectKey: string | null
  /** The agent or conversation that asked; null for the operator. */
  readonly requestedBy: string | null
  readonly state: PlaybookRunState
  readonly steps: readonly PlaybookRunStep[]
  readonly question: PlaybookQuestion | null
  readonly decisions: readonly PlaybookDecision[]
  readonly stop: PlaybookStop | null
  /** How often the step that stopped can be tried again. */
  readonly triesLeft: number
  /** What there is so far; complete when `state` is `done`. */
  readonly result: PlaybookResult
  readonly startedAt: string
  readonly endedAt: string | null
}

/** One step of a playbook, and who would get it now. */
export interface PlaybookPreviewStep {
  readonly id: string
  readonly task: string
  readonly requires: readonly string[]
  readonly uses: readonly string[]
  readonly approval: boolean
  readonly agent: { readonly id: string; readonly name: string } | null
  /** Why that one, or why nobody. */
  readonly reason: string
  readonly missing: readonly string[]
}

/** What a run would do. To look starts nothing and reserves nothing. */
export interface PlaybookPreview {
  /** `revision` is null for a text that is not saved, and for a playbook that cannot run. */
  readonly playbook: { readonly id: string; readonly title: string; readonly revision: number | null; readonly from: string } | null
  /** Whether it could start now, apart from the inputs. */
  readonly ready: boolean
  readonly inputs: readonly PlaybookField[]
  readonly steps: readonly PlaybookPreviewStep[]
  readonly problems: readonly PlaybookProblem[]
}

/** A playbook in the list. */
export interface PlaybookEntry {
  readonly id: string
  readonly title: string
  readonly match: readonly string[]
  readonly inputs: readonly PlaybookField[]
  readonly steps: ReadonlyArray<Pick<PlaybookStep, "id" | "requires" | "approval">>
  /** Null when it has an error and cannot run. */
  readonly revision: number | null
  readonly from: string
}

export interface PlaybookList {
  readonly playbooks: readonly PlaybookEntry[]
  readonly problems: readonly PlaybookProblem[]
  /** Whose playbooks the operator can look at. Empty for everybody else. */
  readonly projects: ReadonlyArray<{ readonly key: string; readonly name: string }>
  readonly mayDecide: boolean
}

/** The newest runs first. */
export interface PlaybookRuns {
  readonly runs: readonly PlaybookRun[]
  /** Whether this reader can answer the question of a run. */
  readonly mayDecide: boolean
}
