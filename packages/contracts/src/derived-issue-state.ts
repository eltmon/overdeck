// Derived issue state (PAN-3917 FR-6).
//
// Overdeck stores no status it can derive. An issue's pipeline state is
// computed at read time from the tracker, the plan home, the PR, checks, git,
// and the terminal backend. This module holds the vocabulary the server
// derives and the dashboard renders; the derivation itself lives in
// `src/lib/overdeck/derived-issue-state.ts`, shared by the CLI and the server.

import { Schema } from "effect"

/**
 * The nine pipeline states of the FR-6 table. They are mutually exclusive and
 * resolved in this precedence (highest first), because the underlying facts
 * overlap:
 *
 *   closed > merged > ready > changes-requested > in-review > working >
 *   parked > planned > backlog
 */
export const IssueState = Schema.Literals([
  "backlog",
  "parked",
  "planned",
  "working",
  "in-review",
  "changes-requested",
  "ready",
  "merged",
  "closed",
])
export type IssueState = typeof IssueState.Type

/** Something the operator has to look at. Orthogonal to `IssueState`. */
export const IssueAttention = Schema.Literals([
  /** An unanswered AskUserQuestion or a permission prompt (a `blocked` pane). */ "needs-you",
  /** Idle for N minutes with unpushed commits. */ "stuck",
  /** 429 or provider-failure text in a pane. */ "api-error",
  /** Auto-start was attempted but no work agent came up. */ "work-not-started",
  /** An open PR on the pipeline branch with no pipeline workspace: never verified or reviewed (PAN-4605). */ "pr-outside-pipeline",
  /** PAN-7128: push_policy is operator and the work waits for the operator's push or pull request. */ "awaiting-push",
])
export type IssueAttention = typeof IssueAttention.Type

/** Latest review decision on the PR, as the forge reports it. */
export const PrReviewState = Schema.Literals([
  "approved",
  "changes-requested",
  "review-requested",
  "commented",
  "none",
])
export type PrReviewState = typeof PrReviewState.Type

/** Aggregate check-run conclusion for the PR head. */
export const PrChecksState = Schema.Literals(["green", "red", "pending"])
export type PrChecksState = typeof PrChecksState.Type

/** An issue's PR checks. `unknown`: nobody has read them yet, so they are neither running nor passed (PAN-7396). */
export const DerivedPrChecksState = Schema.Literals(["green", "red", "pending", "unknown"])
export type DerivedPrChecksState = typeof DerivedPrChecksState.Type

/** The pull request (or merge request) backing an issue. */
export const DerivedPrState = Schema.Struct({
  url: Schema.String,
  number: Schema.Number,
  reviewState: PrReviewState,
  checks: DerivedPrChecksState,
  /** Forge mergeability. `null` when the forge has not computed it yet. */
  mergeable: Schema.NullOr(Schema.Boolean),
  /** Present only when true; survives state: closed (PAN-4290). */
  merged: Schema.optional(Schema.Boolean),
  /** PAN-5934: present only when true — the forge reports the PR as a draft. */
  isDraft: Schema.optional(Schema.Boolean),
  /**
   * PAN-7616: the next three are only on an open pull request whose present head is approved, and for display only: the
   * merge gate never reads them. `approvedAtHead` holds after a restart too, when `ready` waits for the gate's answer.
   */
  approvedAtHead: Schema.optional(Schema.Literal(true)),
  /** Checks of the head that have not finished; absent when nobody read them. */
  checksLeft: Schema.optional(Schema.Number),
  /** When the last check of the head passed (epoch ms); absent while they are not green. */
  checksPassedAt: Schema.optional(Schema.Number),
  /** PAN-8036: the addresses of the open pull requests of the issue, only when there are two or more. For display only. */
  openPrUrls: Schema.optional(Schema.Array(Schema.String)),
})
export type DerivedPrState = typeof DerivedPrState.Type

/**
 * PAN-8021: the review of an issue whose project stays on this computer
 * (`push_policy: never`). It has no pull request, so `pr` stays absent and this
 * says what the server's own records and the local branches prove.
 */
export const DerivedLocalReview = Schema.Struct({
  /** The commit this is about: the branch's commit, or the merged one. */
  head: Schema.String,
  /** `approved` only when the newest review approved exactly `head`. */
  reviewState: PrReviewState,
  /** `green` only when verification passed for exactly `head`. */
  checks: DerivedPrChecksState,
  /** Whether `head` merges into the local target branch. `null`: not asked yet, or git could not tell. */
  mergeable: Schema.NullOr(Schema.Boolean),
  /** `head` is in the local target branch. */
  merged: Schema.Boolean,
  /** Why it cannot be merged yet, for the operator. */
  blockedBy: Schema.optional(Schema.String),
})
export type DerivedLocalReview = typeof DerivedLocalReview.Type

/** The issue's feature branch as git reports it. */
export const DerivedBranchState = Schema.Struct({
  name: Schema.String,
  aheadOfMain: Schema.Number,
  pushed: Schema.Boolean,
  /** PAN-7562: ISO commit time of the local tip. Absent from a git older than 2.41. */
  committedAt: Schema.optional(Schema.String),
})
export type DerivedBranchState = typeof DerivedBranchState.Type

/** The workspace journal's read on a post-planning auto-start (PAN-4399). */
export const DerivedWorkStart = Schema.Struct({
  status: Schema.Literals(["retrying", "not-started"]),
  /** ISO time of the journal entry the status was read from. */
  at: Schema.String,
  error: Schema.optional(Schema.String),
  nextRetryAt: Schema.optional(Schema.String),
  /** The retry is journaled but not actually running because the Deacon is frozen (PAN-4210). Present only when true. */
  held: Schema.optional(Schema.Literal(true)),
  /** PAN-8174: what the start waits for, when it is known: a free network in Docker's address pool. */
  waitsFor: Schema.optional(Schema.Literal("docker-network")),
})
export type DerivedWorkStart = typeof DerivedWorkStart.Type

/** An open pull request the pipeline never picked up (PAN-4605). */
export const DerivedPrOutsidePipeline = Schema.Struct({
  prNumber: Schema.Number,
  /** One operator-facing paragraph naming the PR, the reason and the exact commands. */
  fix: Schema.String,
  /** The other worktree that has the branch checked out, when that is the reason. */
  worktreePath: Schema.optional(Schema.String),
  /**
   * PAN-6824: the linked conversation that is working in `worktreePath` now.
   * While it is set nothing needs the operator, so no attention is derived.
   */
  workingConversation: Schema.optional(Schema.String),
})
export type DerivedPrOutsidePipeline = typeof DerivedPrOutsidePipeline.Type

/**
 * PAN-5279: a merged PR on an open epic's feature branch. An epic lands in
 * slices, so a merged slice is progress, never the epic shipping.
 * PAN-8466: also the merged part of a ticket that asked for its next part.
 */
export const DerivedMergedSlice = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  /** The part the ticket goes on with, and who works on it: its planner, another agent, or nobody yet. */
  nextPart: Schema.optional(Schema.Struct({
    part: Schema.Number,
    mergedPart: Schema.Number,
    phase: Schema.Literals(["planning", "building", "waiting"]),
  })),
})
export type DerivedMergedSlice = typeof DerivedMergedSlice.Type

/**
 * PAN-7128: the open operator-push wait. `push`: the operator pushes the listed
 * repositories; `pull-request`: the push arrived and the PR is not open yet;
 * `nothing-to-push`: every item closed with evidence. `fix` is the operator-facing text.
 */
export const DerivedOperatorPush = Schema.Struct({
  status: Schema.Literals(["push", "pull-request", "nothing-to-push"]),
  at: Schema.String,
  fix: Schema.String,
  repos: Schema.Array(Schema.Struct({
    repoKey: Schema.String,
    path: Schema.String,
    branch: Schema.String,
    commitCount: Schema.Number,
    commits: Schema.Array(Schema.Struct({ sha: Schema.String, subject: Schema.String })),
    /** The command that pushes this repository, leased on the tip `pan done` saw. */
    pushCommand: Schema.String,
  })),
})
export type DerivedOperatorPush = typeof DerivedOperatorPush.Type

/** PAN-7108: a merged issue whose ticket status the tracker owns. Present only while `state` is `merged`. */
export const DerivedTicket = Schema.Struct({
  tracker: Schema.Literals(["jira", "linear", "rally"]),
  /** The status name the tracker reports; absent when no tracker answered. */
  status: Schema.optional(Schema.String),
  /** Overdeck finished its own close-out. */
  closedOut: Schema.Boolean,
})
export type DerivedTicket = typeof DerivedTicket.Type

/**
 * PAN-7452: what happens next to a merged, open issue. `not-live`: the running
 * Overdeck lacks the change, and the issue closes by itself after it has it.
 * `scheduled`: it closes by itself at `closesAt`. `held`: something keeps it
 * open. `manual`: nothing closes it but a person.
 */
export const DerivedCloseOut = Schema.Struct({
  status: Schema.Literals(["not-live", "scheduled", "held", "manual"]),
  /** ISO time; only for `scheduled`. */
  closesAt: Schema.optional(Schema.String),
  /** A few words; only for `held`. */
  reason: Schema.optional(Schema.String),
  /** The full reason, for the hover text and the issue page. */
  details: Schema.optional(Schema.String),
  /** Only for `held`: nothing but a person will move the issue. */
  needsYou: Schema.optional(Schema.Literal(true)),
})
export type DerivedCloseOut = typeof DerivedCloseOut.Type

/**
 * PAN-7616: the steps of an issue on its way to closed. `start`: planned, waits for a start. `tests`, `merge`,
 * `restart` and `closing` wait for the thing they name; in `plan`, `build` and `review` somebody works.
 */
export const IssueStep = Schema.Literals(["plan", "start", "build", "review", "tests", "merge", "restart", "closing"])
export type IssueStep = typeof IssueStep.Type

/** One stay in a step. The moments are epoch ms; a duration would change the state with every read. */
export const IssueStepSpan = Schema.Struct({
  step: IssueStep,
  /** `null`: not known. Only on the present span. */
  from: Schema.NullOr(Schema.Number),
  /** Absent on the present span. */
  to: Schema.optional(Schema.Number),
  /** On `tests`: nobody knows when they passed, so the wait for the merge is in this span too. */
  includesMerge: Schema.optional(Schema.Literal(true)),
})
export type IssueStepSpan = typeof IssueStepSpan.Type

export const DerivedIssueTimes = Schema.Struct({
  /** Oldest first. */
  spans: Schema.Array(IssueStepSpan),
  /** By step: the median time (ms) of one stay in it, from the merged issues of the project. A step with too few of them is absent. */
  usual: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
})
export type DerivedIssueTimes = typeof DerivedIssueTimes.Type

/** PAN-7978: a start of the issue that is being prepared, or that failed. `at` is an ISO time. */
export const DerivedIssueStart = Schema.Struct({
  phase: Schema.Literals(["preparing", "failed"]),
  step: Schema.Literals(["plan", "work"]),
  at: Schema.String,
  /** Only for `failed`: the raw error text. */
  reason: Schema.optional(Schema.String),
})
export type DerivedIssueStart = typeof DerivedIssueStart.Type

/** Everything the dashboard needs to render an issue's pipeline position. */
export const DerivedIssueState = Schema.Struct({
  issueId: Schema.String,
  state: IssueState,
  attention: Schema.optional(IssueAttention),
  pr: Schema.optional(DerivedPrState),
  branch: Schema.optional(DerivedBranchState),
  /**
   * No tracker answered for this issue, so `closed` — the top of the
   * precedence — could not be ruled in or out. Present only in that case; an
   * unresolved tracker read is never reported as an open issue.
   */
  trackerUnknown: Schema.optional(Schema.Literal(true)),
  /**
   * No pull request is shown because the pull requests could not be read, or
   * are not read yet (PAN-7396). `state` then rests on the other facts, and
   * nothing may act on "there is no pull request".
   */
  prUnknown: Schema.optional(Schema.Literal(true)),
  /** A deferred, refused or gave-up post-planning auto-start read from the workspace journal (PAN-4399). */
  workStart: Schema.optional(DerivedWorkStart),
  /** An outside PR the pipeline never picked up (PAN-4605). */
  prOutsidePipeline: Schema.optional(DerivedPrOutsidePipeline),
  /**
   * PAN-5279: the issue is an open epic, or a ticket that goes on with its
   * next part (PAN-8466), and this merged PR is one of its slices. Present instead of `pr`, so no reader takes slice 1's review,
   * checks or merge for the issue's own.
   */
  mergedSlice: Schema.optional(DerivedMergedSlice),
  /**
   * PAN-6944: an issue that spans registered projects has one PR per member
   * project and is `merged` only when every one landed. How many member PRs
   * landed, of how many; present only for such an issue.
   */
  landedCount: Schema.optional(Schema.Number),
  requiredCount: Schema.optional(Schema.Number),
  /**
   * PAN-7580: GitHub or Overdeck refused to merge the approved pull request, and only a person can move it. `text` says
   * what to do and where; `url` is the pull request, absent for a project that stays on this computer (PAN-8021).
   */
  mergeRefusal: Schema.optional(Schema.Struct({ text: Schema.String, url: Schema.optional(Schema.String) })),
  /** PAN-7128: the open operator-push wait, while the operator has the next move. */
  operatorPush: Schema.optional(DerivedOperatorPush),
  /** PAN-8021: the issue's project never leaves this computer. Present only when true. */
  staysLocal: Schema.optional(Schema.Literal(true)),
  /** PAN-8021: its review and merge, once a review was requested. Also present for an issue that was merged that way. */
  localReview: Schema.optional(DerivedLocalReview),
  /** PAN-7130: a live pane carries this issue's token right now. Present only when true. */
  agentLive: Schema.optional(Schema.Literal(true)),
  /** PAN-7108: present only while `state` is `merged` and the tracker owns this ticket's status. */
  ticket: Schema.optional(DerivedTicket),
  /** PAN-7452: present only while `state` is `merged`; absent while it is not known. */
  closeOut: Schema.optional(DerivedCloseOut),
  /** PAN-7616: how long the issue was in each step. Absent in the backlog, and 24 hours after the issue closed. */
  times: Schema.optional(DerivedIssueTimes),
  /**
   * PAN-7198: work went on and no plan was found. `missing`: the workspace is
   * here and has none. `unrecorded`: none on disk or on the remote default
   * branch. `planning`: a planner is live and has not finalized one. Absent
   * when a plan exists, nothing has started, or it cannot be known.
   */
  plan: Schema.optional(Schema.Literals(["missing", "unrecorded", "planning"])),
  /** PAN-8026: present only while `state` is `parked` and a plan is written, because `parked` comes before `planned`. */
  planWritten: Schema.optional(Schema.Literal(true)),
  /** PAN-7978: absent when no start is open or failed. */
  start: Schema.optional(DerivedIssueStart),
})
export type DerivedIssueState = typeof DerivedIssueState.Type

/**
 * PAN-7562: an issue that a conversation worked on. `at` is the ISO time of the
 * newest evidence, `by` its strongest kind, in the order of the union. `workspace`
 * (PAN-7582): it made the issue's workspace.
 */
export interface WorkedIssue {
  issueId: string
  at: string
  by: "commits" | "pull-request" | "workspace" | "issue"
}

export const ISSUE_STATES: readonly IssueState[] = [
  "backlog",
  "parked",
  "planned",
  "working",
  "in-review",
  "changes-requested",
  "ready",
  "merged",
  "closed",
]

/** Highest precedence first — the order `deriveIssueState` resolves in. */
export const ISSUE_STATE_PRECEDENCE: readonly IssueState[] = [
  "closed",
  "merged",
  "ready",
  "changes-requested",
  "in-review",
  "working",
  "parked",
  "planned",
  "backlog",
]

export const ISSUE_ATTENTIONS: readonly IssueAttention[] = ["needs-you", "stuck", "api-error", "work-not-started", "pr-outside-pipeline", "awaiting-push"]

export function isIssueState(value: unknown): value is IssueState {
  return typeof value === "string" && (ISSUE_STATES as readonly string[]).includes(value)
}

export function isIssueAttention(value: unknown): value is IssueAttention {
  return typeof value === "string" && (ISSUE_ATTENTIONS as readonly string[]).includes(value)
}
