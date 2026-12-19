/**
 * The cloister's single read door for forge pull/merge-request facts (PAN-3917).
 *
 * Overdeck stores no status it can derive. Everything the pipeline used to read
 * off a per-issue record or a `review_status` row — is it in review, were
 * changes requested, is it approved, are the checks green, can it merge, did it
 * merge — is answered here from the forge itself:
 *
 *   - GitHub: `gh pr view` through `fetchIssuePullRequest`, which already
 *     discovers the PR from `feature/<id>` / `strike/<id>` and returns
 *     `reviewDecision`, `mergeable`, `statusCheckRollup`, and `mergedAt`.
 *   - GitLab: `glab mr list` for discovery plus `glab mr view -F json` for the
 *     detailed merge status and approval count.
 *
 * Every function takes an optional dep bag so tests inject fixtures instead of
 * running a forge CLI. Nothing here writes anything anywhere.
 */

import { NON_ESSENTIAL_GITHUB_CALLERS } from '@overdeck/contracts';
import { createSettledTtlPromiseCache } from '../concurrency.js';
import { isGitHubAppConfigured } from '../github-app.js';
import { currentGitHubCaller } from '../github-quota/caller-context.js';
import { runGh } from '../github-quota/run-gh.js';
import { appCoversRepo } from '../github-app-installations.js';
import { listOpenGitLabMergeRequests, type GitLabMergeRequestRow } from '../gitlab-merge-requests.js';
import { bumpIssuePrTabCacheGeneration } from '../../dashboard/server/services/pr-tab-cache.js';
import { fetchIssuePullRequest, type IssuePullRequestData } from '../overdeck/pull-requests.js';
import { gitLabReposInOrder, resolveProjectReposForIssue, type ResolvedProjectRepo } from '../project-repos.js';
import { checksPass, withMemberCi } from './member-ci.js';
import { approvalProvenAtHead, recordReadApprovalAtHead } from './approval-at-head.js';
import { gitLabMergeable, undecidedMergeabilityReason } from './gitlab-merge-status.js';
import {
  NO_TRUSTED_AUTHORS,
  OverdeckLoginsIncompleteError,
  defaultAppBotLogin,
  defaultOverdeckLogins,
  defaultReadAuthorKinds,
  isOverdeckIdentity,
  normalizeLogin,
  trustedAuthorsFrom,
  withAuthorKinds,
  type ForgeAuthor,
  type ReadAuthorKinds,
  type TrustedAuthors,
} from './forge-identity.js';
import { listFailedChecks, listFailedTestChecks, type FailedCheck } from './check-failures.js';
import type { GitLabMrApprovals, GitLabMrView } from './gitlab-mr-types.js';
import { parseGitLabHost, parseGitLabProjectPath, readGitLabMrApprovals, viewGitLabMr } from './gitlab-mr-readers.js';
import { readReviewDatabaseIds, verdictOutranks } from './review-order.js';
import { parseUatVerdict } from './uat-verdict-marker.js';
import { parseVerdictMarker, parseVerdictMarkerWithSha, type MarkerVerdict } from './verdict-marker.js';
import { isCiTestRollupCheck } from './verification-tests-mode.js';

export type { ForgeAuthor, ReadAuthorKinds, TrustedAuthors } from './forge-identity.js';
export type { GitLabMrApprovals, GitLabMrView } from './gitlab-mr-types.js';

/** Aggregate verdict over the head commit's checks. */
export type ChecksVerdict = 'green' | 'pending' | 'red' | 'none';

/** GitHub's `reviewDecision`, normalized. GitLab maps approvals onto it. */
export type PrReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;

export interface PrFacts {
  issueId: string;
  forge: 'github' | 'gitlab' | null;
  /** Web URL of the PR/MR, when one exists. */
  url: string | null;
  number: number | null;
  /** True when a PR/MR exists at all (open, closed, or merged). */
  exists: boolean;
  open: boolean;
  merged: boolean;
  closed: boolean;
  draft: boolean;
  headSha: string | null;
  headBranch: string | null;
  reviewDecision: PrReviewDecision;
  approved: boolean;
  /**
   * #3853: `true` only when the approval is proven to stand on the exact head
   * commit: an approval marker whose `sha=` names the head. Anything else,
   * including every forge approval (its review commit is read on the verdict
   * path only, `forgeApprovalAtHead`) and every GitLab MR, is left unset:
   * not proven. The verdict guard refuses a rejection only on proof. The
   * merge gate adds a GitHub review of the head (`withForgeApprovalAtHead`,
   * #3983) before it judges approval.
   */
  approvedAtHead?: boolean;
  changesRequested: boolean;
  /** null when the forge has not computed mergeability yet. */
  mergeable: boolean | null;
  mergeableState: string | null;
  checks: ChecksVerdict;
  /** PAN-5637: read from a member repo that declares `ci: none`; `none` checks pass (`checksPass`). */
  ciNone?: boolean;
  /** PAN-6070: a GitLab MR's head pipeline as `glab mr view` reports it; the automatic merge-set gate reads it. */
  headPipeline?: { status?: string; sha?: string; ref?: string } | null;
  /**
   * PAN-3965: the verdict over just the CI test job's checks (`test`, `test (22)`).
   * With `verification.tests: ci` this is the verification gate's test gate.
   * GitLab reports one pipeline verdict, not per-job checks, so it is `none` there.
   */
  testChecks: ChecksVerdict;
  /**
   * PAN-3965 (review of #3993): the CI test job's failing checks with their
   * conclusions, so a cancelled or timed-out run can be told from a real test
   * failure. Absent when the forge reports no per-check detail (GitLab).
   */
  testCheckFailures?: readonly FailedCheck[];
  /** PAN-4917: every failing check on the head, with its conclusion. GitHub only. */
  checkFailures?: readonly FailedCheck[];
  /**
   * #4021: at least one CI test-job check on the head concluded `SUCCESS`.
   * `testChecks` alone reads a skipped-only test job as green; in
   * `verification.tests: ci` mode merge readiness needs a test run that passed.
   */
  testJobSucceeded?: boolean;
  /**
   * #4036: the newest browser-UAT verdict posted on the PR for the current
   * head commit, read from the verdict comments. `null` when no UAT verdict
   * applies to this head (none was posted, or the head moved since).
   */
  uatVerdict?: UatVerdict | null;
  /**
   * Set when a read the facts depend on failed: the forge lookup itself (every
   * flag is then conservative) or, on an open GitHub PR, PAN-6710, the identity
   * of a marker author the review or UAT verdict hinges on (the flags are read
   * as if that author were untrusted, so the verdict is unknown, not absent).
   */
  error?: string;
  /** PAN-6710: `error` is only that unknown verdict; the PR's URL, state and head were read. */
  verdictUnknown?: true;
}

export { listFailedChecks, listFailedTestChecks, type FailedCheck } from './check-failures.js';
export { formatUatMarker, parseUatVerdict } from './uat-verdict-marker.js';
export { formatVerdictMarker, parseVerdictMarker, parseVerdictMarkerWithSha, type MarkerVerdict } from './verdict-marker.js';
export { parseGitLabProjectPath } from './gitlab-mr-readers.js';
export {
  approvalProvenAtHead,
  cachedApprovalAtHead,
  onApprovalAtHeadChanged,
  recordApprovalAtHead,
  resetApprovalAtHeadCache,
} from './approval-at-head.js';

/** A browser-UAT verdict read back from a PR comment (#4036). */
export interface UatVerdict {
  status: 'passed' | 'failed';
  /** The commit UAT exercised, from the comment's marker; null on a legacy comment. */
  sha: string | null;
  /** When the verdict comment was posted. */
  postedAt: string | null;
}

export interface PrFactsDeps {
  fetchGitHubPr?: typeof fetchIssuePullRequest;
  resolveRepos?: typeof resolveProjectReposForIssue;
  listGitLabMrs?: typeof listOpenGitLabMergeRequests;
  viewGitLabMr?: (projectPath: string, iid: number) => Promise<GitLabMrView>;
  /** The MR's approvals (`GET /projects/:id/merge_requests/:iid/approvals`). */
  readGitLabApprovals?: (projectPath: string, iid: number) => Promise<GitLabMrApprovals>;
  /**
   * The GitHub logins Overdeck posts verdict comments as (the `gh` user, the
   * GitHub App bot). Read only when a verdict marker comes from an author
   * whose association alone does not make it trusted.
   */
  overdeckLogins?: () => Promise<readonly string[]>;
  /**
   * #4066 review: the GitHub App's bot login (`<slug>[bot]`), null without
   * the App; it throws when the App is configured but its slug is unknown
   * (`markerApproversFor`).
   */
  appBotLogin?: () => Promise<string | null>;
  /** PAN-5153: whether the App covers owner/repo; only there is the bot the sole marker approver. */
  appCoversRepo?: (owner: string, repo: string) => Promise<boolean>;
  /** PAN-5153: whether the App is configured on this machine (picks the trust warning). */
  isAppConfigured?: () => boolean;
  /** #4066 review (R3-2): the account type of comment authors, by comment node id. */
  readAuthorKinds?: ReadAuthorKinds;
}

export interface PrFactsOptions {
  /**
   * #4016: read the PR on this head branch first (a strike landing reads
   * `strike/<issue>`), so an open feature PR cannot stand in for it.
   */
  preferBranch?: string;
  /**
   * PAN-4540: skip both caches (this module's and the PR tab's under
   * `fetchIssuePullRequest`); the fresh answer still refreshes them.
   */
  fresh?: boolean;
}

export function emptyPrFacts(issueId: string, error?: string): PrFacts {
  return {
    issueId: issueId.toUpperCase(),
    forge: null,
    url: null,
    number: null,
    exists: false,
    open: false,
    merged: false,
    closed: false,
    draft: false,
    headSha: null,
    headBranch: null,
    reviewDecision: null,
    approved: false,
    changesRequested: false,
    mergeable: null,
    mergeableState: null,
    checks: 'none',
    testChecks: 'none',
    testJobSucceeded: false,
    uatVerdict: null,
    ...(error ? { error } : {}),
  };
}

function normalize(value: string | null | undefined): string {
  return (value ?? '').toUpperCase();
}

/** Aggregate GitHub's `statusCheckRollup` into one verdict. */
function summarizeStatusCheckRollup(
  rollup: IssuePullRequestData['statusCheckRollup'] | null | undefined,
): ChecksVerdict {
  const items = rollup ?? [];
  if (items.length === 0) return 'none';
  let pending = false;
  let failed = false;
  for (const check of items) {
    const status = normalize(check.status);
    const conclusion = normalize(check.conclusion);
    const state = normalize(check.state);
    if (status && status !== 'COMPLETED') pending = true;
    if (status === 'COMPLETED' && conclusion && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion)) failed = true;
    if (state === 'PENDING' || state === 'EXPECTED') pending = true;
    if (state === 'FAILURE' || state === 'ERROR') failed = true;
  }
  if (failed) return 'red';
  if (pending) return 'pending';
  return 'green';
}

/** PAN-3965: the verdict over only the CI test job's checks. */
export function summarizeTestChecks(
  rollup: IssuePullRequestData['statusCheckRollup'] | null | undefined,
): ChecksVerdict {
  return summarizeStatusCheckRollup((rollup ?? []).filter((check) => isCiTestRollupCheck(check)));
}

/**
 * #4021: true when at least one CI test-job check concluded `SUCCESS`. A
 * `SKIPPED` or `NEUTRAL` test job ran no tests, so it does not count.
 */
export function testJobSucceeded(
  rollup: IssuePullRequestData['statusCheckRollup'] | null | undefined,
): boolean {
  return (rollup ?? []).some((check) => (
    isCiTestRollupCheck(check)
    && (normalize(check.conclusion) === 'SUCCESS' || normalize(check.state) === 'SUCCESS')
  ));
}

/** Epoch ms of the PR's head commit, used to age out a stale approval marker. */
function headCommitTime(pr: IssuePullRequestData): number | null {
  const commits = pr.commits ?? [];
  if (commits.length === 0) return null;
  const head = pr.headRefOid ? commits.find((commit) => commit.oid === pr.headRefOid) : undefined;
  const chosen = head ?? commits[commits.length - 1];
  const parsed = Date.parse(chosen?.committedDate ?? chosen?.authoredDate ?? '');
  return Number.isNaN(parsed) ? null : parsed;
}

type PrComment = NonNullable<IssuePullRequestData['comments']>[number];

/** GitHub author associations whose comments carry verdicts (#4040 review). */
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Who may approve by marker: any trusted author (no App), or the App's bot (its slug). */
type MarkerApprovers = 'any-trusted' | ReadonlySet<string>;

/**
 * Whether a comment may declare a verdict. The repository is public and anyone
 * can comment, so a verdict marker counts only from an author GitHub reports
 * as `OWNER`, `MEMBER` or `COLLABORATOR`, or from the identity Overdeck posts
 * verdicts as. Everything else is ignored — a pass, a failure, an approval.
 */
function isTrustedComment(comment: PrComment | undefined, trusted: TrustedAuthors): boolean {
  if (!comment) return false;
  if (TRUSTED_ASSOCIATIONS.has(normalize(comment.authorAssociation))) return true;
  return isOverdeckIdentity(comment.author, trusted);
}

/** A trusted comment's marker counts, except an `APPROVED` one from other than the App's bot. */
function markerCounts(comment: PrComment | undefined, verdict: MarkerVerdict, approvers: MarkerApprovers): boolean {
  if (verdict !== 'APPROVED' || approvers === 'any-trusted') return true;
  return isOverdeckIdentity(comment?.author, { users: new Set(), bots: approvers });
}

function carriesMarker(comment: PrComment | undefined): boolean {
  return parseVerdictMarker(comment?.body) !== null || parseUatVerdict(comment?.body) !== null;
}

/**
 * The verdict declared by the newest marker comment on the PR.
 *
 * An APPROVED marker older than the PR's head commit does not count: a stale
 * approval must never merge commits it never saw. A stale CHANGES_REQUESTED
 * still counts — rework stays owed until a newer verdict says otherwise.
 */
function markerVerdictFromComments(
  pr: IssuePullRequestData,
  trusted: TrustedAuthors,
  approvers: MarkerApprovers,
): MarkerVerdict | null {
  const comments = pr.comments ?? [];
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    if (!isTrustedComment(comments[index], trusted)) continue;
    const verdict = parseVerdictMarker(comments[index]?.body);
    if (!verdict || !markerCounts(comments[index], verdict, approvers)) continue;
    if (verdict === 'APPROVED') {
      const headAt = headCommitTime(pr);
      const commentAt = Date.parse(comments[index]?.createdAt ?? '');
      if (headAt !== null && (Number.isNaN(commentAt) || commentAt < headAt)) return null;
    }
    return verdict;
  }
  return null;
}

/** True when `sha` (full or abbreviated) names the same commit as `head`. */
function sameCommit(sha: string, head: string): boolean {
  const a = sha.toLowerCase();
  const b = head.toLowerCase();
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * #4036: the newest UAT verdict, from a trusted author, that applies to the
 * PR's current head.
 *
 * Only the `overdeck-uat` marker counts. It carries the commit UAT exercised,
 * so it applies when that commit is the head. A marker posted without a commit
 * (the PR head was unreadable) applies when it is at least as new as the head
 * commit, the dating the approval marker uses. A verdict comment posted before
 * the marker existed declares nothing: it reads as no verdict.
 */
function uatVerdictAtHead(pr: IssuePullRequestData, trusted: TrustedAuthors): UatVerdict | null {
  const comments = pr.comments ?? [];
  const head = pr.headRefOid ?? null;
  const headAt = headCommitTime(pr);
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    if (!isTrustedComment(comments[index], trusted)) continue;
    const verdict = parseUatVerdict(comments[index]?.body);
    if (!verdict) continue;
    const postedAt = comments[index]?.createdAt ?? null;
    if (verdict.sha) {
      if (head && !sameCommit(verdict.sha, head)) continue;
    } else if (headAt !== null) {
      const commentAt = Date.parse(postedAt ?? '');
      if (Number.isNaN(commentAt) || commentAt < headAt) continue;
    }
    return { status: verdict.status, sha: verdict.sha, postedAt };
  }
  return null;
}

/**
 * #3853: whether the newest trusted verdict marker is an approval naming the
 * head commit by `sha=`. Only a sha proves it; a marker without one, or one
 * dated by its timestamp, proves nothing.
 */
function approvalMarkerAtHead(pr: IssuePullRequestData, trusted: TrustedAuthors, approvers: MarkerApprovers): boolean {
  const head = pr.headRefOid;
  if (!head) return false;
  const comments = pr.comments ?? [];
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    if (!isTrustedComment(comments[index], trusted)) continue;
    const marker = parseVerdictMarkerWithSha(comments[index]?.body);
    if (!marker || !markerCounts(comments[index], marker.verdict, approvers)) continue;
    return marker.verdict === 'APPROVED' && marker.sha !== null && sameCommit(marker.sha, head);
  }
  return false;
}

function gitHubFacts(
  issueId: string,
  pr: IssuePullRequestData,
  trusted: TrustedAuthors = NO_TRUSTED_AUTHORS,
  approvers: MarkerApprovers = new Set(),
): PrFacts {
  const state = normalize(pr.state);
  const merged = state === 'MERGED' || Boolean(pr.mergedAt);
  const mergeable = normalize(pr.mergeable);
  const decision = normalize(pr.reviewDecision);
  const forgeDecision = decision === 'APPROVED' || decision === 'CHANGES_REQUESTED' ? decision : null;
  // Only consult the marker when the forge itself reached no decision.
  const effective: PrReviewDecision = forgeDecision
    ?? markerVerdictFromComments(pr, trusted, approvers)
    ?? (decision === 'REVIEW_REQUIRED' ? 'REVIEW_REQUIRED' : null);
  return {
    issueId: issueId.toUpperCase(),
    forge: 'github',
    url: pr.url ?? null,
    number: pr.number ?? null,
    exists: true,
    open: state === 'OPEN' && !merged,
    merged,
    closed: state === 'CLOSED' && !merged,
    draft: pr.isDraft === true,
    headSha: pr.headRefOid ?? null,
    headBranch: pr.headRefName ?? null,
    reviewDecision: effective,
    approved: effective === 'APPROVED',
    // #3853: proven only by a marker naming the head. A forge approval's
    // review commit is read on the verdict path alone (`forgeApprovalAtHead`).
    ...(effective === 'APPROVED' && forgeDecision === null && approvalMarkerAtHead(pr, trusted, approvers)
      ? { approvedAtHead: true }
      : {}),
    changesRequested: effective === 'CHANGES_REQUESTED',
    mergeable: mergeable === 'MERGEABLE' ? true : mergeable === 'CONFLICTING' ? false : null,
    mergeableState: pr.mergeable ? pr.mergeable.toLowerCase() : null,
    checks: summarizeStatusCheckRollup(pr.statusCheckRollup),
    testChecks: summarizeTestChecks(pr.statusCheckRollup),
    checkFailures: listFailedChecks(pr.statusCheckRollup),
    testCheckFailures: listFailedTestChecks(pr.statusCheckRollup),
    testJobSucceeded: testJobSucceeded(pr.statusCheckRollup),
    uatVerdict: uatVerdictAtHead(pr, trusted),
  };
}

function gitLabChecks(view: GitLabMrView): ChecksVerdict {
  const status = (view.head_pipeline?.status ?? view.pipeline?.status ?? '').toLowerCase();
  if (!status) return 'none';
  // `skipped` is green, as the board reads it (`toChecksStateFromPipeline`):
  // a pipeline whose jobs all skipped is not one that will ever finish.
  if (status === 'success' || status === 'manual' || status === 'skipped') return 'green';
  if (status === 'failed' || status === 'canceled') return 'red';
  return 'pending';
}

function gitLabFacts(
  issueId: string,
  row: GitLabMergeRequestRow,
  view: GitLabMrView | null,
  approvals: GitLabMrApprovals | null = null,
): PrFacts {
  const state = (view?.state ?? row.state ?? '').toLowerCase();
  const merged = state === 'merged';
  const detailed = view?.detailed_merge_status;
  const mergeable = gitLabMergeable(view ?? {});
  // GitLab has no "request changes" primitive; approval is the only verdict the
  // forge models. #4066 review: approval is positive evidence only, a named
  // approver in `approved_by` (what `glab mr approve` records). A `mergeable`
  // merge status says the pipeline passed and nothing conflicts; with zero
  // approvals required it says nothing about whether anyone approved.
  const approved = (approvals?.approved_by?.length ?? 0) > 0;
  return {
    issueId: issueId.toUpperCase(),
    forge: 'gitlab',
    url: view?.web_url ?? row.web_url ?? null,
    number: view?.iid ?? row.iid ?? null,
    exists: true,
    open: state === 'opened',
    merged,
    closed: state === 'closed',
    draft: view?.draft === true || row.draft === true,
    headSha: view?.sha ?? row.sha ?? null,
    headBranch: view?.source_branch ?? row.source_branch ?? null,
    reviewDecision: approved ? 'APPROVED' : 'REVIEW_REQUIRED',
    approved,
    changesRequested: false,
    mergeable,
    mergeableState: detailed ?? view?.merge_status ?? null,
    checks: view ? gitLabChecks(view) : 'none',
    ...(view ? { headPipeline: view.head_pipeline ?? view.pipeline ?? null } : {}),
    testChecks: 'none',
    testJobSucceeded: false,
    // GitLab MR notes are not read here, so no UAT verdict is observed there.
    uatVerdict: null,
  };
}


/**
 * Read the forge's own account of an issue's pull/merge request.
 *
 * Never throws: a failed lookup comes back as `exists: false` with `error` set,
 * so a caller that gates on `approved`/`mergeable` holds rather than acting on a
 * lookup failure.
 */
/**
 * A short-lived read cache (PAN-3917).
 *
 * Every caller that used to read a status row now asks the forge, and some of
 * them ask per agent on a loop. The cache is process-local and expires in a
 * minute: it stores nothing durable and answers nothing a fresh call would not,
 * it just stops one sweep from running `gh pr view` a dozen times for the same
 * issue. Callers with injected deps bypass it — those are tests and callers
 * that want a specific forge reader.
 * PAN-6442: concurrent callers share one in-flight read (single-flight), keyed
 * by caller tier so an essential caller never waits on a deferrable one that
 * the quota pause gate may hold. An error result is never served from cache.
 */
const PR_FACTS_TTL_MS = 60_000;
const prFactsCache = createSettledTtlPromiseCache<string, PrFacts>(
  PR_FACTS_TTL_MS, () => Date.now(), (facts) => (facts.error ? 0 : PR_FACTS_TTL_MS),
);

/** Drop the cached forge reads. Exported for tests and for `pan reload`. */
export function resetPrFactsCache(): void {
  prFactsCache.invalidate(undefined, { includeInFlight: true });
}

export async function getPrFacts(
  issueId: string,
  deps: PrFactsDeps = {},
  options: PrFactsOptions = {},
): Promise<PrFacts> {
  const cacheable = Object.keys(deps).length === 0 && !options.preferBranch;
  if (!cacheable) return readPrFacts(issueId, deps, options);
  const issue = issueId.toUpperCase();
  const tier = NON_ESSENTIAL_GITHUB_CALLERS.has(currentGitHubCaller() ?? 'other') ? 'deferrable' : 'essential';
  if (options.fresh) {
    for (const t of ['essential', 'deferrable']) prFactsCache.invalidate(`${t}:${issue}`, { includeInFlight: true });
  }
  return prFactsCache(`${tier}:${issue}`, async () => {
    const facts = await readPrFacts(issueId, deps, options);
    // #4066 review: a trusted marker naming the head, read here by any
    // caller, also answers the board's `ready` for that head.
    if (!facts.error) recordReadApprovalAtHead(facts);
    return facts;
  });
}

let warnedMarkerApprovalTrust = false;
/** PAN-5153: uncovered repositories already warned about, by lowercase owner/repo. */
const warnedUncoveredRepos = new Set<string>();

/** Whether a marker comment's author is trusted only if it is one of Overdeck's identities. */
function markerNeedsIdentity(comment: PrComment): boolean {
  return carriesMarker(comment) && !TRUSTED_ASSOCIATIONS.has(normalize(comment.authorAssociation));
}

/**
 * PAN-6710: an identity read the marker judgment needed and could not make.
 * `unknown` picks the comments whose trust it leaves undecided.
 */
interface IdentityGap { cause: string; unknown: (comment: PrComment) => boolean }

const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** The PR with the account type of every marker author that needs one. */
async function withCommentAuthorKinds(pr: IssuePullRequestData, deps: PrFactsDeps, gaps: IdentityGap[]): Promise<IssuePullRequestData> {
  const comments = pr.comments ?? [];
  if (!comments.some(markerNeedsIdentity)) return pr;
  try {
    const read = deps.readAuthorKinds ?? defaultReadAuthorKinds;
    return { ...pr, comments: await withAuthorKinds(comments, markerNeedsIdentity, read, { strict: true }) };
  } catch (cause) {
    // The authors stay untyped, so they match no identity: unknown, not untrusted.
    gaps.push({ cause: `author types: ${causeText(cause)}`, unknown: (c) => markerNeedsIdentity(c) && !c.author?.__typename });
    return pr;
  }
}

/**
 * #4066 review: agents hold the operator's `gh` credentials (`OWNER`), so on a
 * repository the GitHub App covers only its bot approves by marker. Without the
 * App, or on a repository it does not cover (PAN-5153, where the verdict posts
 * as the gh user), any trusted author does, logged once as operator-credential
 * trust. A failed read approves nothing. `CHANGES_REQUESTED` markers are unaffected.
 */
async function markerApproversFor(pr: IssuePullRequestData, deps: PrFactsDeps, gaps: IdentityGap[]): Promise<MarkerApprovers> {
  const hasApprovalMarker = (pr.comments ?? []).some((comment) => parseVerdictMarker(comment.body) === 'APPROVED');
  if (!hasApprovalMarker) return new Set();
  const repo = pr.url?.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
  const covered = repo ? await (deps.appCoversRepo ?? appCoversRepo)(repo[1]!, repo[2]!) : true;
  let bot: string | null = null;
  if (covered) {
    try {
      bot = await (deps.appBotLogin ?? defaultAppBotLogin)();
    } catch (cause) {
      // The App is configured but its bot is unknown: no marker approves, and
      // a bot-typed author's APPROVED marker is unknown (PAN-6710).
      gaps.push({
        cause: `the GitHub App's bot login: ${causeText(cause)}`,
        unknown: (c) => parseVerdictMarker(c.body) === 'APPROVED' && markerNeedsIdentity(c) && c.author?.__typename === 'Bot',
      });
      return new Set();
    }
  }
  if (bot) return new Set([normalizeLogin(bot)]);
  if (repo && !covered && (deps.isAppConfigured ?? isGitHubAppConfigured)()) {
    const key = `${repo[1]}/${repo[2]}`.toLowerCase();
    if (!warnedUncoveredRepos.has(key)) {
      warnedUncoveredRepos.add(key);
      console.warn(`[pr-facts] GitHub App does not cover ${repo[1]}/${repo[2]}: an APPROVED verdict marker counts from any trusted author there. Install the App on ${repo[1]} to close this.`);
    }
    return 'any-trusted';
  }
  if (!warnedMarkerApprovalTrust) {
    warnedMarkerApprovalTrust = true;
    console.warn('[pr-facts] No GitHub App configured: an APPROVED verdict marker counts from any trusted author, '
      + 'i.e. from anyone (any agent) holding the operator\'s GitHub credentials. Configure the App to close this.');
  }
  return 'any-trusted';
}

/**
 * Resolve Overdeck's own logins only when some marker's author needs it.
 * PAN-6710: a partial read judges with what was read; a marker by an author
 * of a missing kind (`Bot`, `User`) is unknown.
 */
async function trustedAuthorsFor(pr: IssuePullRequestData, deps: PrFactsDeps, gaps: IdentityGap[]): Promise<TrustedAuthors> {
  if (!(pr.comments ?? []).some(markerNeedsIdentity)) return NO_TRUSTED_AUTHORS;
  try {
    return trustedAuthorsFrom(await (deps.overdeckLogins ? deps.overdeckLogins() : defaultOverdeckLogins({ requireComplete: true })));
  } catch (cause) {
    const partial = cause instanceof OverdeckLoginsIncompleteError ? cause : null;
    const missing: readonly string[] = partial?.missing ?? ['user', 'bot'];
    const kind = (c: PrComment) => (c.author?.__typename === 'Bot' ? 'bot' : c.author?.__typename === 'User' ? 'user' : '');
    gaps.push({ cause: `Overdeck's logins: ${causeText(cause)}`, unknown: (c) => markerNeedsIdentity(c) && missing.includes(kind(c)) });
    return partial ? trustedAuthorsFrom(partial.logins) : NO_TRUSTED_AUTHORS;
  }
}

/**
 * PAN-6710: on an open PR, the gaps that leave a judged marker unknown: a UAT
 * marker, or a verdict marker when the forge reached no decision of its own.
 */
function identityGapError(pr: IssuePullRequestData, facts: PrFacts, gaps: readonly IdentityGap[]): string | undefined {
  if (gaps.length === 0 || !facts.open) return undefined;
  const decision = normalize(pr.reviewDecision);
  const markerJudged = decision !== 'APPROVED' && decision !== 'CHANGES_REQUESTED';
  const judged = (c: PrComment) => parseUatVerdict(c.body) !== null || (markerJudged && parseVerdictMarker(c.body) !== null);
  const hit = gaps.filter((gap) => (pr.comments ?? []).some((c) => judged(c) && gap.unknown(c)));
  if (hit.length === 0) return undefined;
  return `could not verify who posted a verdict marker on ${facts.url ?? `PR #${facts.number}`} (${hit.map((gap) => gap.cause).join('; ')})`;
}

/** PAN-5638: one GitHub PR's facts from its `gh pr view` payload, under the marker trust rules. */
export async function gitHubPrFacts(issueId: string, view: IssuePullRequestData, deps: PrFactsDeps = {}): Promise<PrFacts> {
  const gaps: IdentityGap[] = [];
  const pr = await withCommentAuthorKinds(view, deps, gaps);
  const facts = gitHubFacts(issueId, pr, await trustedAuthorsFor(pr, deps, gaps), await markerApproversFor(pr, deps, gaps));
  const error = identityGapError(pr, facts, gaps);
  return error ? { ...facts, error, verdictUnknown: true } : facts;
}
async function readPrFacts(issueId: string, deps: PrFactsDeps, options: PrFactsOptions = {}): Promise<PrFacts> {
  const fetchGitHubPr = deps.fetchGitHubPr ?? fetchIssuePullRequest;
  if (options.fresh) bumpIssuePrTabCacheGeneration(issueId);
  try {
    const gh = await fetchGitHubPr(issueId, options.preferBranch ? { preferBranch: options.preferBranch } : {});
    if (gh.pr) return gitHubPrFacts(issueId, gh.pr, deps);
    if (gh.error) return emptyPrFacts(issueId, gh.error);
  } catch (cause) {
    return emptyPrFacts(issueId, `GitHub PR lookup failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  }

  const resolveRepos = deps.resolveRepos ?? resolveProjectReposForIssue;
  let repos: ResolvedProjectRepo[] = [];
  try {
    repos = gitLabReposInOrder(resolveRepos(issueId) ?? []);
  } catch {
    repos = [];
  }

  const listGitLabMrs = deps.listGitLabMrs ?? listOpenGitLabMergeRequests;
  for (const repo of repos) {
    try {
      const rows = await listGitLabMrs(repo.repoPath);
      const branch = repo.sourceBranch;
      const row = rows.find((candidate) => candidate.source_branch === branch);
      if (row?.iid) return withMemberCi(await readGitLabMrFacts(issueId, row, deps), repo);
    } catch (cause) {
      return emptyPrFacts(issueId, `GitLab MR lookup failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  return emptyPrFacts(issueId);
}

/** One GitLab MR's facts from its listing row: its view, then its approvals (PAN-4753 WI-4). */
export async function readGitLabMrFacts(
  issueId: string,
  row: GitLabMergeRequestRow,
  deps: Pick<PrFactsDeps, 'viewGitLabMr' | 'readGitLabApprovals'> = {},
): Promise<PrFacts> {
  const projectPath = parseGitLabProjectPath(row.web_url);
  if (!projectPath || !row.iid) return gitLabFacts(issueId, row, null);
  // PAN-6442 review: direct reads go to the MR URL's own host.
  const host = parseGitLabHost(row.web_url);
  let view: GitLabMrView;
  try {
    view = await (deps.viewGitLabMr ?? ((path, iid) => viewGitLabMr(path, iid, host)))(projectPath, row.iid);
  } catch (cause) {
    // Without the MR view there is no approval, pipeline or mergeability to
    // judge. Keep the row's identity but say why, so a refusal names the
    // lookup failure instead of a missing approval.
    return {
      ...gitLabFacts(issueId, row, null),
      error: `GitLab MR view failed for !${row.iid}: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  try {
    return gitLabFacts(issueId, row, view, await (deps.readGitLabApprovals ?? ((path, iid) => readGitLabMrApprovals(path, iid, host)))(projectPath, row.iid));
  } catch (cause) {
    // No approvals read is no approval: the refusal names the failed read.
    return {
      ...gitLabFacts(issueId, row, view),
      error: `GitLab MR approvals read failed for !${row.iid}: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

/**
 * One GitHub review as `gh pr view --json reviews` reports it, with the
 * author's account type (`__typename`) added where the trust rule needs it.
 */
export interface GitHubReviewRecord {
  /** The review's GraphQL node id, by which its author's type is read. */
  id?: string | null;
  /** PAN-4702: the numeric review id, its posting order (`review-order.ts`). */
  databaseId?: number | null;
  state?: string;
  submittedAt?: string | null;
  authorAssociation?: string | null;
  author?: ForgeAuthor | null;
  commit?: { oid?: string } | null;
}

/** A PR's head and its reviews, each with the commit it judged, from one read. */
export interface GitHubReviewsAtHead {
  headRefOid?: string | null;
  reviews?: ReadonlyArray<GitHubReviewRecord> | null;
}

export type ReadGitHubReviews = (repo: string, number: number) => Promise<GitHubReviewsAtHead>;

/** Review states that are a verdict; `COMMENTED` and `PENDING` do not replace one. */
const VERDICT_REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

/** A verdict review trusted only if its author is one of Overdeck's identities. */
function reviewNeedsIdentity(review: GitHubReviewRecord): boolean {
  return VERDICT_REVIEW_STATES.has(normalize(review.state))
    && !TRUSTED_ASSOCIATIONS.has(normalize(review.authorAssociation));
}

export async function defaultReadGitHubReviews(
  repo: string,
  number: number,
  readAuthorKinds: ReadAuthorKinds = defaultReadAuthorKinds,
): Promise<GitHubReviewsAtHead> {
  const { stdout } = await runGh(
    [
      'pr', 'view', String(number), '--repo', repo, '--json', 'headRefOid,reviews',
      '--jq',
      '{headRefOid, reviews: [.reviews[] | {id, state, submittedAt, authorAssociation, author: {login: .author.login}, commit: {oid: .commit.oid}}]}',
    ],
    { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const read = JSON.parse(stdout) as GitHubReviewsAtHead;
  const ids = await readReviewDatabaseIds(repo, number);
  const reviews = (read.reviews ?? []).map((review) => ({ ...review, databaseId: review.id ? ids.get(review.id) ?? null : null }));
  // #4066 review (R3-2): the review agent's verdicts are the App bot's
  // reviews (`CONTRIBUTOR`), trusted only as a typed `Bot`.
  return { ...read, reviews: await withAuthorKinds(reviews, reviewNeedsIdentity, readAuthorKinds) };
}

/**
 * Whether a review may count toward a merge: the same rule verdict markers
 * follow (`isTrustedComment`). The repository is public, so any GitHub account
 * can submit an APPROVED review; only `OWNER` / `MEMBER` / `COLLABORATOR` or
 * the identity Overdeck posts as counts.
 */
function isTrustedReview(review: GitHubReviewRecord, trusted: TrustedAuthors): boolean {
  if (TRUSTED_ASSOCIATIONS.has(normalize(review.authorAssociation))) return true;
  return isOverdeckIdentity(review.author, trusted);
}

/**
 * #4066 review: each trusted author's latest verdict review, by login. A
 * later `CHANGES_REQUESTED` or a dismissal replaces an earlier approval, the
 * way GitHub itself reads a reviewer's standing verdict; a `COMMENTED` review
 * does not. A review with no author login cannot be attributed, so it is
 * ignored. PAN-4702: "later" is posting order, ranked by `verdictOutranks`.
 */
function latestTrustedVerdicts(
  reviews: ReadonlyArray<GitHubReviewRecord>,
  trusted: TrustedAuthors,
  head: string,
): GitHubReviewRecord[] {
  const latest = new Map<string, { review: GitHubReviewRecord; index: number }>();
  reviews.forEach((review, index) => {
    if (!VERDICT_REVIEW_STATES.has(normalize(review.state))) return;
    const login = review.author?.login;
    if (!login || !isTrustedReview(review, trusted)) return;
    // A person and a bot may share a login; each is its own reviewer.
    const key = `${review.author?.__typename ?? ''}:${normalizeLogin(login)}`;
    const current = latest.get(key);
    if (!current || verdictOutranks({ review, index }, current, head)) latest.set(key, { review, index });
  });
  return [...latest.values()].map((entry) => entry.review);
}

/**
 * #3853: whether a GitHub review approved the exact head commit, by the
 * review's `commit.oid` (`latestReviews` reports that oid empty; `reviews`
 * does not). The verdict guard asks it for an agent's rejection, and the
 * merge gate asks it through {@link withForgeApprovalAtHead}.
 *
 * #4066 review: only a trusted author's review counts (the marker rule), and
 * only each author's latest verdict: an author whose newest review is
 * `CHANGES_REQUESTED` or dismissed has withdrawn the approval. Any trusted
 * author's standing `CHANGES_REQUESTED` leaves the head unapproved.
 *
 * The head is re-read in the same call: a push between the PR read and this
 * one leaves the approval unproven rather than proven against a stale head.
 *
 * `true` is proof. `false` means the reviews were read and none approved the
 * head, an empty list included. `undefined` means it could not be told: not
 * GitHub, no head, the head moved, or the read failed. Only `true` lets the
 * guard refuse.
 */
export async function forgeApprovalAtHead(
  facts: Pick<PrFacts, 'forge' | 'url' | 'number' | 'headSha'>,
  readReviews: ReadGitHubReviews = defaultReadGitHubReviews,
  overdeckLogins: () => Promise<readonly string[]> = defaultOverdeckLogins,
): Promise<boolean | undefined> {
  if (facts.forge !== 'github' || !facts.headSha || !facts.number) return undefined;
  const repo = facts.url?.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
  if (!repo) return undefined;
  const head = facts.headSha.toLowerCase();
  try {
    const read = await readReviews(`${repo[1]}/${repo[2]}`, facts.number);
    if (read.headRefOid?.toLowerCase() !== head) return undefined;
    const reviews = read.reviews ?? [];
    // Overdeck's own logins are resolved only when some review's author is
    // not trusted by association alone.
    let trusted: TrustedAuthors = NO_TRUSTED_AUTHORS;
    if (reviews.some(reviewNeedsIdentity)) {
      try {
        trusted = trustedAuthorsFrom(await overdeckLogins());
      } catch {
        trusted = NO_TRUSTED_AUTHORS;
      }
    }
    const standing = latestTrustedVerdicts(reviews, trusted, head);
    if (standing.some((review) => normalize(review.state) === 'CHANGES_REQUESTED')) return false;
    return standing.some((review) => (
      normalize(review.state) === 'APPROVED' && review.commit?.oid?.toLowerCase() === head
    ));
  } catch {
    return undefined;
  }
}

/**
 * #3983: the facts with a GitHub review approving the exact head folded into
 * `approvedAtHead`, for the merge gate. A marker naming the head already set
 * it, so the reviews are read only when it is not proven yet, no rework is
 * owed, and the PR is otherwise mergeable (open, not a draft, green, forge
 * `mergeable`): the gate refuses every other PR whatever its reviews say, so
 * the merge-ready walk costs no extra read for them. `forgeApprovalAtHead`
 * re-reads the head, so a push between the two reads leaves the approval
 * unproven.
 */
export async function withForgeApprovalAtHead(
  facts: PrFacts,
  readReviews?: ReadGitHubReviews,
  overdeckLogins?: () => Promise<readonly string[]>,
): Promise<PrFacts> {
  if (
    facts.forge !== 'github' || facts.approvedAtHead === true || facts.changesRequested
    || !facts.open || facts.draft || facts.checks !== 'green' || facts.mergeable !== true
  ) {
    return facts;
  }
  const proven = await forgeApprovalAtHead(facts, readReviews, overdeckLogins);
  return proven === true ? { ...facts, approvedAtHead: true } : facts;
}

/** PAN-5876: the readiness reason for CI still running on the head; the merge queue waits on it. */
export const CI_PENDING_REASON = 'CI checks still pending on PR HEAD';

export interface MergeReadiness {
  ready: boolean;
  /** Present when `ready` is false: the single reason that blocks the merge. */
  reason?: string;
}

/**
 * Project and issue policy the forge facts are judged against. Both default to
 * off, so a caller that passes nothing gets FR-9's approved + green + mergeable.
 * `cloister/merge-gate.ts` resolves both for an issue.
 */
export interface MergeReadinessPolicy {
  /**
   * #4021: the project runs `verification.tests: ci`, so CI is the only place
   * tests run and the CI test job must have passed on the head. Only GitHub
   * reports per-job checks; a GitLab pipeline is judged by `checks` alone.
   */
  ciTestsRequired?: boolean;
  /**
   * #4036: UAT is required for the issue (`issueHoldsForUat`: its
   * `auto-merge` / `hold-for-uat` label, else the project's
   * `auto_merge_default`, else the global `flywheel.require_uat_before_merge`),
   * so a failed UAT verdict at the current head blocks the merge.
   */
  uatRequired?: boolean;
  /**
   * #3983: on GitHub, approval for a merge must be proven on the exact head
   * (`approvedAtHead`): a trusted marker whose `sha=` is the head, or a GitHub
   * review approving it (`withForgeApprovalAtHead`). `reviewDecision` alone
   * never counts. A GitLab approval is the forge's own and is taken as it is.
   */
  requireApprovalAtHead?: boolean;
  /** PAN-4750: `false` waives approval entirely (operator-started strike merge only). */
  requireApproval?: boolean;
}

/**
 * FR-9's ready set: approved + checks green + forge `mergeable`, plus the CI
 * test job (#4021) and a failed required UAT (#4036) when `policy` asks for
 * them. One reason is returned, in the order an operator would want to see it.
 */
export function evaluateMergeReadiness(facts: PrFacts, policy: MergeReadinessPolicy = {}): MergeReadiness {
  const head = facts.headSha ?? 'unknown';
  if (facts.error) return { ready: false, reason: facts.error };
  if (!facts.exists) return { ready: false, reason: 'no pull request for this issue' };
  if (facts.merged) return { ready: false, reason: 'PR is already merged' };
  if (facts.closed) return { ready: false, reason: 'PR is closed' };
  if (facts.draft) return { ready: false, reason: 'PR is a draft' };
  if (facts.changesRequested) return { ready: false, reason: 'latest review requested changes' };
  if (policy.requireApproval === false) {
    // PAN-4750: no approval rule applies; every other check below still does.
  } else if (policy.requireApprovalAtHead && facts.forge === 'github') {
    // PAN-4540: the reviews are read only for a green, mergeable PR
    // (withForgeApprovalAtHead), so an unproven approval on any other PR is a
    // missing read, not a missing review. Let the checks and mergeability
    // below give the real reason; neither lets such a PR through.
    if (!approvalProvenAtHead(facts) && facts.checks === 'green' && facts.mergeable === true) {
      return {
        ready: false,
        reason: `PR is not approved at PR HEAD ${head} (needs a review approving that commit)`,
      };
    }
  } else if (policy.requireApprovalAtHead ? !approvalProvenAtHead(facts) : !facts.approved) {
    return { ready: false, reason: 'PR is not approved' };
  }
  // FR-9 is a positive test on both: `none` (no checks reported for the head
  // commit) and `null` (the forge has not computed mergeability yet) are the
  // absence of evidence, not evidence of readiness. Merging on either is how a
  // red or conflicting branch reaches main. PAN-5637: `none` passes only for a `ci: none` member (`checksPass`).
  if (facts.checks === 'red') return { ready: false, reason: `CI checks failing on PR HEAD ${head}` };
  if (facts.checks === 'pending') return { ready: false, reason: `${CI_PENDING_REASON} ${head}` };
  if (!checksPass(facts)) return { ready: false, reason: `no CI checks reported on PR HEAD ${head}` };
  // #4021: with tests on CI, "every present check is green" is not enough. A
  // workflow change that renames or drops the test job, or a path filter or
  // job-level `if:` that skips it, would otherwise merge code no test ran on.
  if (policy.ciTestsRequired && facts.forge === 'github' && !facts.testJobSucceeded) {
    return {
      ready: false,
      reason: facts.testChecks === 'none'
        ? `no CI test job reported on PR HEAD ${head} (verification.tests: ci)`
        : `the CI test job was skipped on PR HEAD ${head} (verification.tests: ci)`,
    };
  }
  // #4036: a failed UAT at this head is evidence the code does not work.
  if (policy.uatRequired && facts.uatVerdict?.status === 'failed') {
    return { ready: false, reason: `browser UAT failed on PR HEAD ${facts.uatVerdict.sha ?? head}` };
  }
  if (facts.mergeable !== true) {
    return {
      ready: false,
      reason: facts.mergeable === false
        ? `PR is not mergeable${facts.mergeableState ? ` (state=${facts.mergeableState})` : ''}`
        : undecidedMergeabilityReason(facts.forge ?? '', facts.mergeableState),
    };
  }
  return { ready: true };
}

export interface LatestPrReview {
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | string;
  /** The commit the reviewer reviewed. */
  commitId: string | null;
  submittedAt: string | null;
  author: string | null;
}
