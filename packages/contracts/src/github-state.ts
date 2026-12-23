import { Schema } from "effect"

import { PullRequestKey, PullRequestSnapshot } from "./pull-request-links"

// ─── GitHub state views (PAN-6698) ───────────────────────────────────────────
//
// What the dashboard knows about one pull request or one branch's CI. The wait
// routes answer with these, and the GitHub state store publishes them as
// `github.pr_state_changed` and `github.ci_state_changed`. A derived cache,
// never authority: a merge, a verdict or a DoD check reads GitHub itself.

export const PrStateView = Schema.Struct({
  key: PullRequestKey,
  snapshot: PullRequestSnapshot,
  headSha: Schema.NullOr(Schema.String),
  /** Increases on every observed change. */
  version: Schema.Number,
  observedAt: Schema.String,
})
export type PrStateView = typeof PrStateView.Type

/** One GitHub Actions suite of a commit. */
export const CiSuiteView = Schema.Struct({
  id: Schema.String,
  workflowPath: Schema.NullOr(Schema.String),
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  /** Decides the CI result. */
  isCi: Schema.Boolean,
})
export type CiSuiteView = typeof CiSuiteView.Type

/** The newest decisive (`success` or `failure`) CI result on a branch. */
export const CiVerdictView = Schema.Struct({
  sha: Schema.String,
  conclusion: Schema.String,
  url: Schema.NullOr(Schema.String),
  at: Schema.String,
})
export type CiVerdictView = typeof CiVerdictView.Type

export const CiStateView = Schema.Struct({
  repository: Schema.String,
  branch: Schema.String,
  /** The branch's CI head: the newest commit CI was started for. */
  headSha: Schema.NullOr(Schema.String),
  /** The commit `suites` belong to: the one asked for, else the CI head. */
  sha: Schema.NullOr(Schema.String),
  suites: Schema.Array(CiSuiteView),
  /** Whether the repository has the CI workflow; null until GitHub answered. */
  hasCiWorkflow: Schema.NullOr(Schema.Boolean),
  verdict: Schema.NullOr(CiVerdictView),
  /**
   * Commits whose CI passed, newest first; empty unless `hasCiWorkflow` is true.
   * Candidates only: a commit somebody waited on is recorded here even when it
   * is not on the branch, so check ancestry before you build one (PAN-7036).
   */
  greenCommits: Schema.Array(Schema.String),
  firstSeenAt: Schema.NullOr(Schema.String),
  headFirstSeenAt: Schema.NullOr(Schema.String),
  /** False while a finished result still needs a fresh read. */
  confirmed: Schema.Boolean,
  version: Schema.Number,
  observedAt: Schema.String,
})
export type CiStateView = typeof CiStateView.Type

/** Open pull requests the read model holds at most, newest `observedAt` first. */
export const GITHUB_PRS_READ_MODEL_LIMIT = 200

/** `<host>/<owner>/<repo>#<number>`, the key of `githubPrs`. */
export function pullRequestKeyId(key: PullRequestKey): string {
  return `${key.host}/${key.repository}#${key.number}`
}
