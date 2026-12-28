import { Schema } from "effect"

// ─── GitHub API quota (PAN-4264) ─────────────────────────────────────────────
//
// Shared vocabulary for the GitHub quota ledger (`src/lib/github-quota/`), the
// dashboard snapshot, and `pan doctor github-quota`. The ledger records which
// named Overdeck subsystem ("caller") spent which GitHub limit ("pool" +
// "bucket"), so a rate-limit refusal can be explained instead of guessed at.

/**
 * The closed list of logical GitHub callers. Every call names one (PAN-6698
 * FR-3). `other` and `app-rest` are what a call with no name records in
 * production; under a test runner such a call throws instead. `pr-sync` stays
 * so older ledger lines still parse.
 */
export const GITHUB_QUOTA_CALLERS = [
  "pipeline-membership",
  "pr-cache",
  "pr-sync",
  "ci-repair",
  "issue-poller",
  "close-out",
  "tracker-client",
  "app-rest",
  "quota-sampler",
  "agent",
  "pr-adoption",
  "other",
  // PAN-6698 D-11.
  "github-state",
  "merge",
  "review",
  "ci-feedback",
  "lifecycle",
  "pr-facts",
  "cli",
  "ui",
  "plan-usage",
  "mirror",
  // PAN-7743: whether the GitHub App is installed in a repository, when nobody else named the question.
  "github-app",
] as const
export const GitHubQuotaCaller = Schema.Literals(GITHUB_QUOTA_CALLERS)
export type GitHubQuotaCaller = typeof GitHubQuotaCaller.Type

/**
 * Read-model pollers and user-interface reads whose data can be stale for
 * minutes without harm. Only these callers are skipped while the hourly limit
 * is used up; every other caller (merge, verdict recording, tracker writes,
 * agents) is essential and never paused. In a burst pause the kind of the call
 * decides instead, not its caller (PAN-7625, `github-quota/burst-pause.ts`).
 */
export const NON_ESSENTIAL_GITHUB_CALLERS: ReadonlySet<GitHubQuotaCaller> = new Set<GitHubQuotaCaller>([
  "pipeline-membership",
  "pr-cache",
  "pr-sync",
  "ci-repair",
  "issue-poller",
  "close-out",
  "github-state",
  "ui",
])

/**
 * The GitHub identity whose limit a call spends: `user` is the `gh` CLI token,
 * `pat` is the `GITHUB_TOKEN` personal access token, `app` is a GitHub App
 * installation token.
 */
export const GITHUB_QUOTA_POOLS = ["user", "pat", "app"] as const
export const GitHubQuotaPool = Schema.Literals(GITHUB_QUOTA_POOLS)
export type GitHubQuotaPool = typeof GitHubQuotaPool.Type

/** The limit counter inside a pool. `rest` is what GitHub calls `core`. */
export const GITHUB_QUOTA_BUCKETS = ["graphql", "rest"] as const
export const GitHubQuotaBucket = Schema.Literals(GITHUB_QUOTA_BUCKETS)
export type GitHubQuotaBucket = typeof GitHubQuotaBucket.Type

/** PAN-6698: the endpoint family of one call; burst limits apply per family. */
export const GITHUB_QUOTA_FAMILIES = ["graphql", "core", "actions", "checks", "search", "other"] as const
export const GitHubQuotaFamily = Schema.Literals(GITHUB_QUOTA_FAMILIES)
export type GitHubQuotaFamily = typeof GitHubQuotaFamily.Type

/** Primary = the hourly budget; secondary = GitHub's burst/abuse limit. */
export const GitHubRateLimitKind = Schema.Literals(["primary", "secondary"])
export type GitHubRateLimitKind = typeof GitHubRateLimitKind.Type

/** Points spent and calls made in one bucket. */
export const GitHubQuotaUsage = Schema.Struct({
  points: Schema.Number,
  calls: Schema.Number,
})
export type GitHubQuotaUsage = typeof GitHubQuotaUsage.Type

/** One caller's metered usage over the last hour. */
export const GitHubQuotaCallerUsage = Schema.Struct({
  caller: GitHubQuotaCaller,
  graphql: GitHubQuotaUsage,
  rest: GitHubQuotaUsage,
  /** True when any counted call had an estimated (not GitHub-reported) cost. */
  estimated: Schema.Boolean,
  /** PAN-7396: requests in the last hour that got no answer; absent when none. Not part of `calls`. */
  unreachable: Schema.optional(Schema.Number),
})
export type GitHubQuotaCallerUsage = typeof GitHubQuotaCallerUsage.Type

/** The latest `/rate_limit` (or header) reading for one pool and bucket. */
export const GitHubQuotaSample = Schema.Struct({
  pool: GitHubQuotaPool,
  bucket: GitHubQuotaBucket,
  /** ISO time the sample was taken. */
  ts: Schema.String,
  remaining: Schema.Number,
  limit: Schema.Number,
  /** ISO time the bucket's hourly window resets. */
  resetAt: Schema.optional(Schema.String),
})
export type GitHubQuotaSample = typeof GitHubQuotaSample.Type

/**
 * An active pause (`~/.overdeck/github-quota/pause.json`). Without `family`
 * it pauses the whole pool and bucket; with `family` (PAN-6698, a secondary
 * limit) it pauses only that endpoint family of the pool and bucket.
 */
export const GitHubQuotaPause = Schema.Struct({
  pool: GitHubQuotaPool,
  bucket: GitHubQuotaBucket,
  family: Schema.optional(GitHubQuotaFamily),
  kind: GitHubRateLimitKind,
  /** The caller whose refused call started the pause. */
  caller: GitHubQuotaCaller,
  /** ISO time the pause started. */
  since: Schema.String,
  /** ISO time the pause ends. */
  until: Schema.String,
  /** PAN-7625: GitHub itself said when a burst pause ends. Absent: the end is Overdeck's guess. */
  exact: Schema.optional(Schema.Boolean),
})
export type GitHubQuotaPause = typeof GitHubQuotaPause.Type

/** The shortest pause GitHub asks for when it names no time. */
export const SHORTEST_BURST_PAUSE_MS = 60_000

/**
 * PAN-7625: when a call that waits for the end of a burst pause goes on (epoch ms). Without a word of GitHub about the
 * end, that is one minute after the refusal. The longer guesses are for looks: a merge would stand for 15 minutes because of one.
 */
export function waitingCallsGoOnAt(pause: Pick<GitHubQuotaPause, "until" | "since" | "exact">): number {
  const until = Date.parse(pause.until)
  return pause.exact ? until : Math.min(until, Date.parse(pause.since) + SHORTEST_BURST_PAUSE_MS)
}

/** PAN-6698: one caller's metered usage in one endpoint family over the last hour. */
export const GitHubQuotaFamilyUsage = Schema.Struct({
  caller: GitHubQuotaCaller,
  /** `unknown` counts lines that carry no family (written before PAN-6698, or by an older agent shim). */
  family: Schema.Literals([...GITHUB_QUOTA_FAMILIES, "unknown"]),
  points: Schema.Number,
  calls: Schema.Number,
})
export type GitHubQuotaFamilyUsage = typeof GitHubQuotaFamilyUsage.Type

/** PAN-6698: one operation's metered usage over the last hour (`pr view`, `GET repos/:o/:r/actions/runs`). */
export const GitHubQuotaOpUsage = Schema.Struct({
  op: Schema.String,
  family: Schema.optional(GitHubQuotaFamily),
  points: Schema.Number,
  calls: Schema.Number,
})
export type GitHubQuotaOpUsage = typeof GitHubQuotaOpUsage.Type

/** PAN-6698: one rate-limit refusal seen in the last hour, with what GitHub said about it. */
export const GitHubQuotaRefusalRecord = Schema.Struct({
  /** ISO time of the refused call. */
  ts: Schema.String,
  kind: GitHubRateLimitKind,
  caller: GitHubQuotaCaller,
  pool: GitHubQuotaPool,
  bucket: GitHubQuotaBucket,
  family: Schema.optional(GitHubQuotaFamily),
  op: Schema.optional(Schema.String),
  /** HTTP status of the refusal. */
  status: Schema.optional(Schema.Number),
  /** `x-ratelimit-resource`: the GitHub limit the refusal was charged to. */
  resource: Schema.optional(Schema.String),
  /** `x-ratelimit-remaining` on the refusal. */
  remaining: Schema.optional(Schema.Number),
  /** `retry-after` seconds. */
  retryAfterSec: Schema.optional(Schema.Number),
})
export type GitHubQuotaRefusalRecord = typeof GitHubQuotaRefusalRecord.Type

/**
 * PAN-6698: points the latest sample of one pool and bucket shows spent that
 * no metered caller claims. `null` when the pool and bucket have no sample.
 */
export const GitHubQuotaUnattributed = Schema.Struct({
  pool: GitHubQuotaPool,
  bucket: GitHubQuotaBucket,
  points: Schema.NullOr(Schema.Number),
})
export type GitHubQuotaUnattributed = typeof GitHubQuotaUnattributed.Type

/**
 * The operator-facing quota view — identical to the body of
 * `GET /api/github-quota`, so the pill, the banner and the CLI read one shape.
 * Derived runtime state: published with `emitOnly`, never persisted.
 */
export const GitHubQuotaSnapshot = Schema.Struct({
  /** ISO time the snapshot was built. */
  generatedAt: Schema.String,
  /** The `gh` account login. Local display only; never sent to telemetry. */
  login: Schema.NullOr(Schema.String),
  /** Per-caller usage in the last hour, highest total points first. */
  callers: Schema.Array(GitHubQuotaCallerUsage),
  /** The latest sample per pool and bucket. */
  samples: Schema.Array(GitHubQuotaSample),
  /** Active pauses; empty when GitHub calls are not paused. */
  pauses: Schema.Array(GitHubQuotaPause),
  /** True when this machine's own metered usage cannot explain a primary limit. */
  ownUsageLow: Schema.Boolean,
  /** User-pool GraphQL points the latest sample shows spent but no metered caller claims. */
  unattributed: Schema.Number,
  /** Refusals observed in the last hour. */
  refusals: Schema.Struct({ primary: Schema.Number, secondary: Schema.Number }),
  /** PAN-6698: usage per caller and endpoint family, highest points first. */
  families: Schema.optional(Schema.Array(GitHubQuotaFamilyUsage)),
  /** PAN-6698: the ten operations that spent the most points. */
  topOps: Schema.optional(Schema.Array(GitHubQuotaOpUsage)),
  /** PAN-6698: the last hour's refusals, newest first (at most 50). */
  refusalLog: Schema.optional(Schema.Array(GitHubQuotaRefusalRecord)),
  /** PAN-6698: the unattributed gap for `user graphql`, `user rest` and `app rest`. */
  unattributedByPool: Schema.optional(Schema.Array(GitHubQuotaUnattributed)),
})
export type GitHubQuotaSnapshot = typeof GitHubQuotaSnapshot.Type
