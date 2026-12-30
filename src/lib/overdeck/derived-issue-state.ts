/**
 * Derived issue state (PAN-3917 FR-6).
 *
 * ONE implementation, shared by the CLI (`pan show`) and the dashboard server.
 * It lives in `lib/` because both import from here; the server service is a
 * thin adapter that feeds it the facts it already has cached.
 *
 * Overdeck stores no status it can derive. An issue's pipeline position is
 * computed here, at read time, from the owners of the underlying facts:
 *
 *   - the tracker owns the issue (open/closed, labels)
 *   - the plan home owns the spec (`<planHome>/.pan/specs/`)
 *   - the terminal backend owns pane liveness (its own `list()` inventory)
 *   - git owns the feature branch
 *   - the forge owns the PR, its review state, its checks, and mergeability
 *
 * Nothing here writes anything back.
 *
 * ## The FR-6 table
 *
 * | State             | Rule                                                            |
 * | ----------------- | --------------------------------------------------------------- |
 * | backlog           | issue open, no spec file                                          |
 * | parked            | tracker label `parked`, or listed in `.pan/parked.md`             |
 * | planned           | spec file exists, also when it is only on the feature branch      |
 * | working           | a live pane whose `issue` token is this issue, or (tracker open, no PR) a commit ahead of main that is not planning, or a plan that says it was started |
 * | in-review         | PR open (any review state but changes-requested), or a reviewer pane live |
 * | changes-requested | latest PR review state is `CHANGES_REQUESTED`                     |
 * | ready             | PR approved, checks green, `mergeable` true                       |
 * | merged            | PR merged (never for an open `epic` issue — see below)            |
 * | closed            | issue closed                                                      |
 *
 * PAN-8011: the commit that stores the plan starts nothing. `branch-work.ts` tells
 * planning from work; what git cannot answer counts as work.
 *
 * PAN-5279: an epic lands in slices. On an open issue labeled `epic`, a merged
 * PR is a merged slice, not the issue shipping: the state falls through to the
 * rows below as if there were no PR, the PR is reported as `mergedSlice`
 * instead of `pr`, and the feature branch's ahead-of-main count is ignored —
 * a squash merge leaves the slice's own commits looking unmerged, so only a
 * live pane means `working`.
 *
 * The rows overlap — an open issue can have a spec, a live pane, and an
 * approved PR all at once — so they resolve in one fixed precedence, highest
 * first (`ISSUE_STATE_PRECEDENCE` in `@overdeck/contracts`):
 *
 *   closed > merged > ready > changes-requested > in-review > working >
 *   parked > planned > backlog
 *
 * That precedence is what makes the W1 parked note work: an open PR with a
 * review requested or checks pending lands on `in-review`, which outranks
 * `parked`, so the pipeline owning the next move is never reported as parked.
 *
 * ## Attention
 *
 * Orthogonal to the state, and resolved in its own precedence:
 * `needs-you` > `api-error` > `stuck`. A blocked pane is a question addressed
 * to the operator and outranks an inferred stall.
 */

import { readFileSync } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  BackendPane,
  DerivedBranchState,
  DerivedIssueState,
  DerivedLocalReview, DerivedOperatorPush,
  DerivedPrOutsidePipeline,
  DerivedPrState,
  DerivedTicket,
  DerivedWorkStart,
  IssueAttention, IssueState,
  PrChecksState,
  PrReviewState,
} from '@overdeck/contracts';
import { isPaneStateLive, terminalHandle } from '@overdeck/contracts';

import { hasEpicLabel } from '../backlog/pickup.js';
import { readBranchWithGit, readStartFacts } from './branch-work.js';
import { loadPushFacts, localReviewStateOf, visibleOperatorPush } from './derived-local-review.js';
import { derivePlanFact, planEvidenceFor, readRecordedPlans, type PlanEvidence, type RecordedPlanLookup } from './derived-plan-fact.js';
import { listSpecIssues, specExistsFor, specExistsInWorkspace } from './derived-spec-exists.js';

export { specExistsFor };
import { checksState, type CheckRow, type HeadRuns } from '../ci/checks-rule.js';
import { isUnsupported } from '../terminal-backends/types.js';
import type { BackendAgentSnapshot, TerminalBackend } from '../terminal-backends/types.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { RALLY_ID } from '../issue-id-pattern.js';
import { findProjectByPath, resolveProjectFromIssueSync } from '../projects.js';
import { inferProjectForge } from '../project-repos.js';
import { cachedApprovalAtHead } from '../cloister/approval-at-head.js';
import { readOpenOperatorDecision } from '../cloister/operator-decision.js';
import { verificationDeferralNeedsYou } from '../cloister/deferred-verification.js';
import type { MergeRefusal } from '../cloister/merge-refusal.js';
import { readPipelineJournal } from '../cloister/pipeline-journal.js';
import { isDeftPipelineIssue } from '../deft/issue-pipeline.js';
import { deriveWorkStart, readWorkStartFacts, type WorkStartFacts } from './work-start-state.js';
import { externalReviewCheckout, type ExternalReviewCheckout } from '../workspace-manager/issue-members.js';
import { pipelineBranchFor, readPrOutsidePipeline } from './pr-outside-pipeline.js';
import { gitWorktreeList } from '../git/worktree-list.js';
import { readFeatureBranchesCached } from './feature-branch-cache.js';
import { type GlabMrRow, loadGitLabPrsForIssues, type LoadedPr, readMrWithGlab, readRepoMergeRequests } from './gitlab-mr-listing.js';
import { paneLooksLikeApiError, readTmuxPaneText } from './derived-pane-text.js';
import { mayHoldGitHubPullRequests } from './github-listing-repos.js';
import { type GhPrRow, isPartialListing, readMergedPullRequestForBranch, readRepoPullRequests } from './pr-listing.js';
import { loadMemberMergeAggregate, type MemberListingReaders, memberCountFacts } from './derived-member-state.js';
import { type GitHubRowReaders, isPolyrepoProject, loadGitHubMemberPrsForIssues } from './github-member-prs.js';
import type { StoredMergedPr } from './stored-merged-prs.js';
import { mergedTicketFacts } from '../lifecycle/ticket-close-out.js';
import { mergeRefusalFact, stuckMerge } from './derived-merge-refusal.js';
import { checkNumbers, derivedPr, journalApprovesHead } from './derived-pr-facts.js';

export {
  type GhPrRow,
  invalidateRepoPullRequests,
  listRepoPullRequests,
  listRepoPullRequestsStaleOk,
  PR_CACHE_TTL_MS,
  PR_LISTING_MAX_STALE_MS,
  readOpenRepoPullRequests,
  readRepoPullRequests,
  readRepoPullRequestsStaleOk,
} from './pr-listing.js';

export {
  fetchOpenMergeRequests,
  gitLabMrSources,
  type GlabMrListingApi,
  type GlabMrRow,
  listRepoMergeRequests,
  loadGitLabPrsForIssues,
  type LoadedPr,
  mrFromGlabRow,
  readRepoMergeRequests,
  readRepoMergeRequestsStaleOk,
  toChecksStateFromPipeline,
} from './gitlab-mr-listing.js';

/** Idle for this long with unpushed commits is `stuck`. */
export const DEFAULT_STUCK_AFTER_MS = 20 * 60_000;

// ─── the snapshot the pure function reads ────────────────────────────────────

/**
 * Every fact `deriveIssueState` needs, already extracted. The loader below
 * fills one of these; tests construct one directly.
 */
export interface IssueStateFacts {
  readonly issueId: string;
  /**
   * Tracker state. A closed issue is `closed` whatever else is true. `null`
   * means no tracker answered — never the same thing as open, so the closed
   * row simply cannot be claimed and the answer says so (`trackerUnknown`).
   */
  readonly issueOpen: boolean | null;
  /** Tracker labels, lower-cased by the loader. */
  readonly labels: readonly string[];
  /** The issue appears in `<planHome>/.pan/parked.md`. */
  readonly parkedListed: boolean;
  /** `<planHome>/.pan/specs/*<ISSUE>*.xbrief.json` exists on main or the feature branch. */
  readonly specExists: boolean;
  /** PAN-8011: what the branch's commits and the plan's status prove (`readStartFacts`). */
  readonly onlyPlanning?: boolean; readonly planStarted?: boolean;
  /** Live panes carrying this issue's token, from the terminal backend. */
  readonly panes: readonly BackendPane[];
  readonly branch?: DerivedBranchState;
  readonly pr?: DerivedPrState;
  /** PAN-7396: no `pr`, because the pull requests could not be read. */
  readonly prUnknown?: boolean;
  /**
   * #4066 review: the merge gate's approval answer for the PR's current head
   * (`approvalProvenAtHead`, cached per head by the gate). Only `true`
   * derives `ready`; unknown never does.
   */
  readonly prApprovedAtHead?: boolean;
  /** The PR merged. Carried separately: a merged PR reports no review state. */
  readonly prMerged: boolean;
  /** A pane printed provider-failure text (429, overloaded, upstream error). */
  readonly apiError: boolean;
  readonly now: number;
  /** Override for `DEFAULT_STUCK_AFTER_MS`. */
  readonly stuckAfterMs?: number;
  /** PAN-4383: an open operator decision in the issue's pipeline journal. */
  readonly operatorDecisionOpen?: boolean;
  /**
   * PAN-5762: a deferred verification the journal says needs the operator (the
   * stack would not start `VERIFICATION_DEFERRAL_CAP` times at one head, or
   * its retry kept being refused). See `verificationDeferralNeedsYou`.
   */
  readonly verificationDeferralNeedsYou?: boolean;
  /** PAN-7580: the merge of the pull request's head was refused, and only a person can move it (`refusalNeedsPerson`). */
  readonly mergeRefusal?: MergeRefusal;
  /** The workspace journal's read on a post-planning auto-start (PAN-4399), when one exists. */
  readonly workStart?: DerivedWorkStart;
  /** An open PR on the pipeline branch that no pipeline workspace picked up (PAN-4605). */
  readonly prOutsidePipeline?: DerivedPrOutsidePipeline;
  /** PAN-4820: the issue runs on Deft's pipeline, so no Overdeck approval is expected (AD-4). */
  readonly deftPipeline?: boolean;
  /** PAN-6944: a spanning issue's landed and required member PR counts (`derived-member-state.ts`). */
  readonly landedCount?: number;
  readonly requiredCount?: number;
  /** PAN-7128: the open operator-push wait, and whether the issue's project sets push_policy: operator. */
  readonly operatorPush?: DerivedOperatorPush; readonly operatorPushPolicy?: boolean; readonly staysLocal?: true; readonly localReview?: DerivedLocalReview; // PAN-8021
  /** PAN-7108: a merged, kept issue's ticket facts (`mergedTicketFacts`); present only then. */
  readonly ticket?: DerivedTicket;
  /** PAN-7198: what the loaders' search for a plan found (`derived-plan-fact.ts`). */
  readonly planEvidence?: PlanEvidence;
}

// ─── the pure function ───────────────────────────────────────────────────────

// PAN-5013: a `done` pane (turn finished, harness at its prompt) is live.
function isLive(pane: BackendPane): boolean {
  return isPaneStateLive(pane.state);
}

/**
 * PAN-5279: the issue is open, labeled `epic`, and its PR merged — a slice
 * landed, the epic did not. An unknown tracker (`issueOpen: null`) never
 * qualifies: without the tracker there is no label to read.
 */
export function isOpenEpicWithMergedSlice(facts: Pick<IssueStateFacts, 'issueOpen' | 'labels' | 'prMerged'>): boolean {
  return facts.issueOpen === true && facts.prMerged && hasEpicLabel(facts.labels);
}

function deriveState(facts: IssueStateFacts): IssueState {
  if (facts.issueOpen === false) return 'closed';
  const mergedSlice = isOpenEpicWithMergedSlice(facts);
  if (facts.prMerged && !mergedSlice) return 'merged';

  const pr = mergedSlice ? undefined : facts.pr;
  const livePanes = facts.panes.filter(isLive);

  if (pr) {
    // #4066 review: `ready` is the merge gate's own approval rule, read from
    // the gate's cached answer for this head, never the forge's
    // `reviewDecision` (empty without branch protection, and stale on a push).
    if (
      (facts.prApprovedAtHead === true || facts.deftPipeline === true) && pr.reviewState !== 'changes-requested'
      && pr.checks === 'green' && pr.mergeable === true
    ) {
      return 'ready';
    }
    if (pr.reviewState === 'changes-requested') return 'changes-requested';
    // Any other open PR is in review. GitHub reports no review decision when
    // branch protection does not require one, or once a reviewer is removed —
    // the issue is still the pipeline's move, never parked (the W1 note).
    return 'in-review';
  }
  const local = localReviewStateOf(facts.localReview); if (local) return local; // PAN-8021: no pull request says it.
  if (livePanes.some((pane) => pane.role === 'review' || pane.role === 'test' || pane.role === 'uat')) {
    return 'in-review';
  }

  if (livePanes.length > 0) return 'working';
  // A squash-merged slice leaves its own commits ahead of main, so for a
  // merged-slice epic the branch says nothing about new work.
  // PAN-7130: a squash merge leaves the branch ahead of main for good, so with no tracker answer commits prove nothing.
  // PAN-8011: commits that are not known to be planning count as work.
  const ahead = facts.onlyPlanning === undefined ? (facts.branch?.aheadOfMain ?? 0) > 0 : !facts.onlyPlanning;
  if (!mergedSlice && facts.issueOpen !== null && (ahead || facts.planStarted === true)) return 'working';

  if (facts.labels.includes('parked') || facts.parkedListed) return 'parked';
  if (facts.specExists) return 'planned';
  return 'backlog';
}

function deriveAttention(facts: IssueStateFacts): IssueAttention | undefined {
  const livePanes = facts.panes.filter(isLive);
  // PAN-4383: the agent asked the operator with `pan ask` and waits for the answer.
  if (facts.operatorDecisionOpen === true) return 'needs-you';
  // PAN-5762: the stack would not start, so verification cannot run. A merge
  // or a close ends it: no later verification run will supersede the deferral.
  if (facts.verificationDeferralNeedsYou === true && !facts.prMerged && facts.issueOpen !== false) return 'needs-you';

  if (stuckMerge(facts)) return 'needs-you';

  // An unanswered AskUserQuestion or a permission prompt: the backend reports
  // the pane as `blocked`.
  if (livePanes.some((pane) => pane.state === 'blocked')) return 'needs-you';
  if (visibleOperatorPush(facts)) return 'awaiting-push'; // PAN-7128: the operator has the next move.

  if (facts.apiError) return 'api-error';
  // PAN-6824: a conversation still working on the branch requests the review itself.
  if (facts.prOutsidePipeline && !facts.prOutsidePipeline.workingConversation && facts.issueOpen !== false) return 'pr-outside-pipeline';

  const stuckAfterMs = facts.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS;
  const unpushedWork = facts.branch !== undefined
    && facts.branch.aheadOfMain > 0
    && !facts.branch.pushed;
  if (!unpushedWork || facts.operatorPushPolicy === true) return undefined; // PAN-7128: unpushed is the plan there.
  const idled = livePanes.some((pane) => (
    (pane.state === 'idle' || pane.state === 'done')
    && pane.stateSince !== undefined
    && facts.now - pane.stateSince > stuckAfterMs
  ));
  return idled ? 'stuck' : undefined;
}

/** The FR-6 table, as a pure function over an extracted snapshot. */
export function deriveIssueState(facts: IssueStateFacts): DerivedIssueState {
  const attention = deriveAttention(facts);
  const state = deriveState(facts);
  const derived: { -readonly [K in keyof DerivedIssueState]: DerivedIssueState[K] } = {
    issueId: facts.issueId,
    state,
  };
  if (state === 'merged' && facts.ticket) derived.ticket = facts.ticket;
  const plan = derivePlanFact(facts, state);
  if (plan) derived.plan = plan;
  if (attention) derived.attention = attention;
  const stuck = stuckMerge(facts);
  if (stuck) derived.mergeRefusal = stuck;
  if (facts.issueOpen === null) derived.trackerUnknown = true;
  // PAN-7130: present only when a live pane carries this issue's token.
  if (facts.panes.some(isLive)) derived.agentLive = true;
  if (facts.pr && isOpenEpicWithMergedSlice(facts)) derived.mergedSlice = { number: facts.pr.number, url: facts.pr.url };
  else if (facts.pr) derived.pr = facts.pr;
  else if (facts.prUnknown) derived.prUnknown = true;
  if (facts.staysLocal) derived.staysLocal = true; if (facts.localReview) derived.localReview = facts.localReview;
  if (facts.branch) derived.branch = facts.branch;
  if (facts.requiredCount !== undefined) { derived.landedCount = facts.landedCount ?? 0; derived.requiredCount = facts.requiredCount; }
  if (facts.prOutsidePipeline && facts.issueOpen !== false) derived.prOutsidePipeline = facts.prOutsidePipeline;
  const operatorPush = visibleOperatorPush(facts); if (operatorPush) derived.operatorPush = operatorPush;
  // PAN-4399: a post-planning auto-start's journal read only means anything
  // while there is no PR and no live pane already telling the same story,
  // and the issue is still open — a closed issue is never "waiting on you".
  if (facts.issueOpen !== false && !facts.pr && !facts.prUnknown && !facts.prMerged && facts.panes.filter(isLive).length === 0 && facts.workStart && !facts.localReview) {
    derived.workStart = facts.workStart;
    if (facts.workStart.status === 'not-started' && !derived.attention) {
      derived.attention = 'work-not-started';
    }
  }
  return derived;
}

// ─── the async loader ────────────────────────────────────────────────────────

export interface IssueStateLoaderDeps {
  readonly now?: () => number;
  readonly panes?: readonly BackendPane[];
  /**
   * The tracker row, when the caller already holds it (the dashboard reads it
   * from its issue cache). Without it, `readIssue` runs — by default the
   * configured trackers themselves.
   */
  readonly issue?: TrackerIssueFacts;
  /** Read the tracker row. `null` means no tracker answered, NOT "open". */
  readonly readIssue?: (issueId: string) => Promise<TrackerIssueFacts | null>;
  readonly readPr?: (issueId: string, projectPath: string, branch: string) => Promise<LoadedPr | null>;
  readonly readBranch?: (projectPath: string, branch: string) => Promise<DerivedBranchState | null>;
  readonly readPaneText?: (pane: BackendPane) => Promise<string>;
  readonly stuckAfterMs?: number;
  /**
   * #4066 review: the merge gate's approval answer for an issue's PR at a head;
   * `cachedApprovalAtHead` (no forge read) by default.
   */
  readonly approvalAtHead?: (issueId: string, headSha: string | null | undefined) => boolean | undefined;
  /** The workspace journal read behind `workStart` (PAN-4399); `readWorkStartFacts` by default. */
  readonly readWorkStart?: (issueId: string, projectPath: string) => WorkStartFacts | null;
  /** The outside-PR read behind `prOutsidePipeline` (PAN-4605); `readPrOutsidePipeline` by default. */
  readonly readPrOutsidePipeline?: typeof readPrOutsidePipeline;
  /** PAN-4820: `isDeftPipelineIssue` by default. */
  readonly isDeftPipeline?: (issueId: string) => Promise<boolean>;
  /** PAN-6480: the GitLab MR listing per repo; `readRepoMergeRequests` when omitted. */
  readonly readMergeRequests?: (repoPath: string) => Promise<readonly GlabMrRow[] | null>;
  /**
   * PAN-5791: one GitHub member repo's listing for a polyrepo project, null
   * when the read failed; `readRepoPullRequests` when omitted. Such a
   * project never reads `listPullRequests`: its root is not a repo. PAN-6944:
   * also each member listing of an issue that spans registered projects.
   */
  readonly readMemberPullRequests?: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
  /**
   * PAN-7130: stored merged PRs, read only when the listing has no PR and the
   * tracker does not say the issue is open. No default: omitted, it never runs.
   */
  readonly readStoredMergedPrs?: (projectPath: string, issueIds: readonly string[]) => Promise<Map<string, StoredMergedPr>>;
}

/** The tracker's answer for one issue. */
export interface TrackerIssueFacts {
  readonly open: boolean;
  readonly labels: readonly string[];
  /** The tracker's title, when the read carried one. */
  readonly title?: string;
  /** PAN-7108: the tracker's own status name (`issue.rawState`), when the read carried one. */
  readonly status?: string;
}

/**
 * The merge gate's approval answer for the issue's open PR. A polyrepo issue's
 * combined PR or MR (PAN-5791, #6818) carries every member's head, and each head
 * has its own answer: the issue is approved only when every one is `true`.
 */
function approvedAtEveryHead(
  issueId: string,
  pr: LoadedPr,
  approvalAtHead: (issueId: string, headSha: string | null | undefined, url?: string) => boolean | undefined,
): boolean {
  return pr.openHeads?.every(({ headSha, url }) => approvalAtHead(issueId, headSha, url) === true) ?? approvalAtHead(issueId, pr.headSha) === true;
}

/** PAN-4605: an open, non-draft PR on exactly the issue's pipeline branch. */
function qualifiesForOutsidePrCheck(issueId: string, pr: LoadedPr | null | undefined): pr is LoadedPr {
  // PAN-7003: a PR reviewed from a recorded external worktree is not outside the pipeline.
  return !!pr && !pr.merged && pr.isDraft !== true && pr.headRef === pipelineBranchFor(issueId) && externalCheckoutOf(issueId) === null;
}

/** PAN-7003: the recorded external review worktree, or null. A damaged record reads as none: a board read never throws. */
function externalCheckoutOf(issueId: string): ExternalReviewCheckout | null {
  try {
    return externalReviewCheckout(issueId);
  } catch {
    return null;
  }
}

function featureBranchFor(issueId: string): string {
  return externalCheckoutOf(issueId)?.branch ?? `feature/${issueId.toLowerCase()}`;
}

/** `gh pr view` review decision → the contract's review state. */
export function toReviewState(reviewDecision: string | null | undefined, reviewRequested: boolean): PrReviewState {
  switch ((reviewDecision ?? '').toUpperCase()) {
    case 'APPROVED': return 'approved';
    case 'CHANGES_REQUESTED': return 'changes-requested';
    case 'REVIEW_REQUIRED': return 'review-requested';
    case 'COMMENTED': return 'commented';
    default: return reviewRequested ? 'review-requested' : 'none';
  }
}

/**
 * `statusCheckRollup` rows → the aggregate check state, by the shared rule
 * (PAN-6339, `ci/checks-rule.ts`). Without `head`, `green` says only that no
 * present check is failing or running; CI may not have created its jobs yet.
 */
export function toChecksState(rollup: readonly CheckRow[] | undefined, head?: HeadRuns): PrChecksState {
  return checksState(rollup ?? [], head);
}

/**
 * A `gh` row's check state, whether or not it carries `statusCheckRollup`.
 * The closed PR listing (PAN-5042) never fetches the rollup — it would cost
 * the same GraphQL timeout the split exists to avoid — so a merged/closed
 * row answers from `mergedAt`/`state` instead: 'green' for anything that
 * merged, 'pending' otherwise. This value is display only; nothing gates on
 * a closed row's checks.
 */
export function checksFromGhRow(row: Pick<GhPrRow, 'statusCheckRollup' | 'mergedAt' | 'state'>): PrChecksState {
  if (row.statusCheckRollup !== undefined) return toChecksState(row.statusCheckRollup);
  if (row.mergedAt || (row.state ?? '').toUpperCase() === 'MERGED') return 'green';
  return 'pending';
}

/** A `gh` row → the PR facts, or null when the PR is closed without merging. */
export function prFromGhRow(row: GhPrRow): LoadedPr | null {
  if (typeof row.number !== 'number') return null;
  const merged = Boolean(row.mergedAt);
  // A closed-unmerged PR is not this issue's PR any more: reporting it would
  // pin the issue at `in-review` forever.
  if (!merged && (row.state ?? '').toUpperCase() !== 'OPEN') return null;
  return {
    url: row.url ?? '',
    number: row.number,
    reviewState: toReviewState(row.reviewDecision, (row.reviewRequests?.length ?? 0) > 0),
    checks: row.statusCheckRollup === undefined && !merged ? 'unknown' : checksFromGhRow(row),
    mergeable: row.mergeable === 'MERGEABLE' ? true : row.mergeable === 'CONFLICTING' ? false : null,
    merged,
    headSha: row.headRefOid ?? null,
    ...(row.headRefName ? { headRef: row.headRefName } : {}),
    isDraft: row.isDraft === true,
    ...(merged ? {} : checkNumbers(row.statusCheckRollup)),
  };
}

/**
 * PAN-5279: the one PR a branch reports, for the single-issue and the batch
 * loader alike. An epic's branch carries a PR per slice, so pick the open one
 * (the slice in flight), else the newest merged one. A closed-unmerged row is
 * not a candidate at all.
 */
export function choosePrForBranch(rows: readonly GhPrRow[], branch: string): LoadedPr | null {
  let newestMerged: LoadedPr | null = null;
  for (const row of rows) {
    if (row.headRefName !== branch) continue;
    const pr = prFromGhRow(row);
    if (!pr) continue;
    if (!pr.merged) return pr;
    if (!newestMerged || pr.number > newestMerged.number) newestMerged = pr;
  }
  return newestMerged;
}

const GH_ROW_READERS: GitHubRowReaders = { toPr: prFromGhRow, choose: choosePrForBranch };

/** PAN-6944: a spanning issue's member listings, through the nullable reads (an unread member is unknown). */
function memberReaders(deps: IssueStateLoaderDeps): MemberListingReaders {
  return { github: deps.readMemberPullRequests ?? readRepoPullRequests, gitlab: deps.readMergeRequests ?? readRepoMergeRequests, choose: choosePrForBranch };
}

/**
 * PAN-7130, PAN-7425: whether a stored merged PR may answer for the issue. Not
 * for an open one, which may have been reopened for more work, unless its label
 * says that it was merged and only waits for its close-out.
 */
function mayTakeStoredMerge(issue: { open: boolean; labels?: readonly string[] } | null | undefined): boolean {
  return issue?.open !== true || (issue.labels ?? []).some((label) => ['merged', 'verifying-on-main'].includes(label.toLowerCase()));
}

/** Undefined when a listing could not be read, or older pull requests are missing from it (PAN-7396, PAN-7425). */
async function readPrWithGh(issueId: string, projectPath: string, branch: string, readRows = readRepoPullRequests): Promise<LoadedPr | null | undefined> {
  // PAN-5791: a polyrepo root is not a repo; the issue's PR is in its GitHub member repos.
  if (isPolyrepoProject(projectPath)) {
    const unread = new Set<string>();
    const prs = await loadGitHubMemberPrsForIssues(projectPath, [issueId], GH_ROW_READERS, { readPullRequests: readRows, unread });
    return prs.get(issueId.toUpperCase()) ?? (unread.size > 0 ? undefined : null);
  }
  const rows = await readRows(projectPath);
  if (rows) return choosePrForBranch(rows, branch) ?? (isPartialListing(rows, branch) ? undefined : null);
  return (await mayHoldGitHubPullRequests(projectPath)) ? undefined : null;
}

/** PAN-5310: the per-issue merged-PR read for a backfilled issue the repo listing missed. */
async function readMergedPrForIssue(issueId: string, projectPath: string): Promise<LoadedPr | null> {
  const row = await readMergedPullRequestForBranch(projectPath, featureBranchFor(issueId));
  return row ? prFromGhRow(row) : null;
}

// ─── GitLab ──────────────────────────────────────────────────────────────────

/**
 * GitHub or GitLab, from the project's REPO configuration — never its tracker.
 * MYN's tracker is Linear while its forge is GitLab, so reading `tracker` here
 * would send every MIN issue down the `gh` path and derive it as `working`
 * forever. `inferProjectForgeSync` is the canonical resolver.
 */
export function forgeForProject(projectPath: string): 'github' | 'gitlab' {
  const project = findProjectByPath(projectPath);
  if (!project) return 'github';
  return inferProjectForge(project) ?? 'github';
}

type IssuePrReader = (issueId: string, projectPath: string, branch: string) => Promise<LoadedPr | null | undefined>;
function forgeReader(projectPath: string, readRows?: typeof readRepoPullRequests): IssuePrReader {
  if (forgeForProject(projectPath) === 'gitlab') return (issueId, path, branch) => readMrWithGlab(issueId, path, branch);
  return (issueId, path, branch) => readPrWithGh(issueId, path, branch, readRows);
}

/** `<planHome>/.pan/parked.md` is the operator's parked list. */
export function parkedListedIn(issueId: string, projectPath: string): boolean {
  const { panDir } = getProjectPanPaths(projectPath);
  try {
    const text = readFileSync(join(panDir, 'parked.md'), 'utf-8');
    return new RegExp(`\\b${issueId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text);
  } catch {
    return false;
  }
}

/**
 * One backend snapshot as the dashboard read model carries it. The pane's
 * `stateSince` is remembered across refreshes — a pane that has not changed
 * state keeps the moment it entered it, or nothing could ever look `stuck`.
 */
export function paneFromBackendSnapshot(
  snapshot: BackendAgentSnapshot,
  now: number,
  previous?: BackendPane,
): BackendPane {
  const tokens = snapshot.tokens;
  const pane: { -readonly [K in keyof BackendPane]: BackendPane[K] } = {
    id: snapshot.paneId,
    harness: tokens.harness ?? 'unknown',
    model: tokens.model ?? 'unknown',
    state: snapshot.state,
    stateSince: previous && previous.state === snapshot.state && previous.stateSince !== undefined
      ? previous.stateSince
      : now,
    terminalId: terminalHandle(snapshot.terminalId),
  };
  if (tokens.issue) pane.issue = tokens.issue;
  if (tokens.role) pane.role = tokens.role;
  if (snapshot.agentId) pane.agentId = snapshot.agentId;
  if (snapshot.cwd) pane.workspace = snapshot.cwd;
  return pane;
}

/**
 * Pane liveness from the selected terminal backend's own inventory (D10). The
 * dashboard passes its cached inventory instead; this is what the CLI uses.
 */
export async function listPanesWithBackend(now: number): Promise<readonly BackendPane[]> {
  const { Effect } = await import('effect');
  const { resolveLaunchBackend } = await import('../terminal-backends/launch.js');

  const read = async (backend: TerminalBackend): Promise<readonly BackendPane[] | null> => {
    const snapshots = await Effect.runPromise(
      backend.list().pipe(Effect.catch(() => Effect.succeed(null))),
    );
    if (snapshots === null || isUnsupported(snapshots)) return null;
    return snapshots.map((snapshot) => paneFromBackendSnapshot(snapshot, now));
  };

  try {
    const backend = await resolveLaunchBackend();
    const panes = await read(backend);
    if (panes) return panes;
    // PAN-3956 D8: a Herdr host never reads tmux as a fallback inventory —
    // an unreadable Herdr is "no panes known", not whatever tmux happens to hold.
    return [];
  } catch {
    return [];
  }
}

/**
 * The tracker row, from whichever configured tracker knows this issue —
 * GitHub, Linear, GitLab or Rally. A GitHub-resolved id is read from GitHub
 * first, ahead of the configured tracker order; otherwise the config order
 * applies. `null` when none of them answered: unknown, never "open".
 */
export async function readIssueFromTracker(issueId: string): Promise<TrackerIssueFacts | null> {
  const { loadConfigSync } = await import('../config.js');
  const factory = await import('../tracker/factory.js');
  const { resolveGitHubIssue, resolveTrackerType } = await import('../tracker-utils.js');
  const { Effect } = await import('effect');

  // PAN-5152: a Jira issue is read from its project's Jira tracker first; a Rally one only from Rally (PAN-6605).
  const owner = resolveTrackerType(issueId);
  if (owner === 'jira' || owner === 'rally') {
    try {
      const issue = await Effect.runPromise((owner === 'jira' ? factory.createJiraTrackerForIssue(issueId) : factory.createRallyTrackerForIssue(issueId)).getIssue(issueId));
      return { open: issue.state !== 'closed', labels: issue.labels ?? [], ...(issue.title ? { title: issue.title } : {}), ...(issue.rawState ? { status: issue.rawState } : {}) };
    } catch {
      if (owner === 'rally') return null; // When Jira did not answer, the configured trackers below may.
    }
  }

  let trackers;
  try {
    trackers = loadConfigSync().trackers;
  } catch {
    return null;
  }
  if (!trackers) return null;

  // A GitHub tracker is configured with ONE owner/repo, but an issue id names
  // its repo through its prefix (PAN-, TIN-, …). Reading `PAN-1` against the
  // configured repo would answer about a different issue entirely.
  const gh = resolveGitHubIssue(issueId);

  const configured = [trackers.primary, ...(trackers.secondary ? [trackers.secondary] : [])];
  // PAN-5310: the id's prefix maps it to a GitHub repo, which outranks the
  // global tracker order — a Linear-primary machine still reads LEX-609 from GitHub.
  const order = gh.isGitHub ? ['github' as const, ...configured.filter((type) => type !== 'github')] : configured;
  for (const type of order) {
    try {
      if (type === 'github' && !gh.isGitHub) continue;
      const tracker = type === 'github' && gh.isGitHub
        ? factory.createTracker({ ...trackers.github, type: 'github', owner: gh.owner, repo: gh.repo })
        : factory.createTrackerFromConfig(trackers, type);
      const issue = await Effect.runPromise(tracker.getIssue(issueId));
      return { open: issue.state !== 'closed', labels: issue.labels ?? [], ...(issue.title ? { title: issue.title } : {}), ...(issue.rawState ? { status: issue.rawState } : {}) };
    } catch {
      // This tracker does not know the issue (or could not be reached); the
      // next one may.
    }
  }
  return null;
}

/** PAN-4383: the issue workspace's journal holds an open `pan ask` decision. */
function operatorDecisionOpenFor(issueId: string, projectPath: string): boolean {
  return readOpenOperatorDecision(join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`)) !== null;
}

/** PAN-5762: the issue workspace's journal holds a deferred verification that needs the operator. */
function verificationDeferralNeedsYouFor(issueId: string, projectPath: string): boolean {
  return verificationDeferralNeedsYou(readPipelineJournal(journalFolder(issueId, projectPath)));
}

/** PAN-7003: the verification of an external worktree is journaled there. */
const journalFolder = (issueId: string, projectPath: string): string => externalCheckoutOf(issueId)?.path ?? join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);

/** PAN-7198: the issue has a PR, a live pane, commits of its own, or a closed ticket. */
function isPastPlanning(facts: { pr: unknown; panes: readonly BackendPane[]; branch: DerivedBranchState | null; issue: TrackerIssueFacts | null }): boolean {
  return Boolean(facts.pr) || facts.panes.some(isLive) || (facts.branch?.aheadOfMain ?? 0) > 0 || facts.issue?.open === false;
}

/**
 * The single async loader: one pass over the owners, producing the snapshot
 * `deriveIssueState` reads. Every IO is injectable so tests stay offline.
 */
export async function loadIssueStateFacts(
  issueId: string,
  deps: IssueStateLoaderDeps = {},
): Promise<IssueStateFacts> {
  const now = (deps.now ?? Date.now)();
  const project = resolveProjectFromIssueSync(issueId);
  const projectPath = project?.projectPath ?? process.cwd();
  const branchName = featureBranchFor(issueId);

  const panes = deps.panes
    ?? (await listPanesWithBackend(now)).filter((pane) => pane.issue === issueId.toUpperCase());

  const issue = deps.issue ?? await (deps.readIssue ?? readIssueFromTracker)(issueId);
  const readBranch = deps.readBranch ?? readBranchWithGit;
  const branch = await readBranch(projectPath, branchName);
  // PAN-6944: a spanning issue's PR is the member aggregate's; its home PR alone never merges it.
  const members = await loadMemberMergeAggregate(issueId, memberReaders(deps));
  let pr = members ? members.primaryPr : await (deps.readPr ?? forgeReader(projectPath, deps.readMemberPullRequests))(issueId, projectPath, branchName);
  let prUnknown = members ? members.prUnknown === true : pr === undefined;
  if (!members && !pr && mayTakeStoredMerge(issue) && deps.readStoredMergedPrs) {
    pr = (await deps.readStoredMergedPrs(projectPath, [issueId])).get(issueId.toUpperCase())?.pr ?? null;
    if (pr) prUnknown = false;
  }

  const readPaneText = deps.readPaneText ?? readTmuxPaneText;
  let apiError = false;
  for (const pane of panes) {
    if (pane.state === 'exited') continue;
    if (paneLooksLikeApiError(await readPaneText(pane))) { apiError = true; break; }
  }

  const readWorkStart = deps.readWorkStart ?? readWorkStartFacts;
  const workStartFacts = !pr ? readWorkStart(issueId, projectPath) : null;
  const workStart = workStartFacts ? deriveWorkStart(workStartFacts, now) : undefined;
  const prOutsidePipeline = qualifiesForOutsidePrCheck(issueId, pr)
    ? await (deps.readPrOutsidePipeline ?? readPrOutsidePipeline)({
      issueId, projectPath, prNumber: pr.number, listWorktrees: () => gitWorktreeList(projectPath),
    })
    : undefined;

  const start = await readStartFacts({
    issueId, projectPath, open: issue?.open === true, hasPr: Boolean(pr), hasLivePane: panes.some(isLive), branch, readBranch,
    specExists: specExistsFor(issueId, projectPath), startMissing: workStart !== undefined,
  });
  // PAN-7198: without a registered project there is no place to look for a plan.
  const planEvidence = project ? await planEvidenceFor(issueId, projectPath, {
    specExists: start.specExists,
    hasWorkspaceDir: await access(join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`)).then(() => true, () => false),
    pastPlanning: isPastPlanning({ pr, panes, branch, issue }),
  }, () => readRecordedPlans(projectPath)) : undefined;

  const facts: IssueStateFacts = {
    issueId: issueId.toUpperCase(),
    // No tracker answer is `null` — unknown — and never a silent "open".
    issueOpen: issue ? issue.open : null,
    labels: (issue?.labels ?? []).map((label) => label.toLowerCase()),
    parkedListed: parkedListedIn(issueId, projectPath),
    ...start,
    ...(planEvidence ? { planEvidence } : {}),
    panes,
    prMerged: pr?.merged ?? false, prUnknown,
    apiError,
    now,
    ...(branch ? { branch } : {}),
    ...(pr ? { pr: derivedPr(pr, approvedAtEveryHead(issueId, pr, deps.approvalAtHead ?? cachedApprovalAtHead) || journalApprovesHead(journalFolder(issueId, projectPath), pr)) } : {}),
    ...(pr && !pr.merged ? { prApprovedAtHead: approvedAtEveryHead(issueId, pr, deps.approvalAtHead ?? cachedApprovalAtHead) } : {}),
    ...(deps.stuckAfterMs !== undefined ? { stuckAfterMs: deps.stuckAfterMs } : {}),
    ...(project ? { operatorDecisionOpen: operatorDecisionOpenFor(issueId, project.projectPath) } : {}),
    ...(project && verificationDeferralNeedsYouFor(issueId, project.projectPath) ? { verificationDeferralNeedsYou: true } : {}),
    ...(project ? mergeRefusalFact(journalFolder(issueId, project.projectPath), pr) : {}),
    ...(workStart ? { workStart } : {}),
    ...(prOutsidePipeline ? { prOutsidePipeline } : {}),
    ...((await (deps.isDeftPipeline ?? isDeftPipelineIssue)(issueId)) ? { deftPipeline: true } : {}),
    ...memberCountFacts(members),
    ...await loadPushFacts(issueId, project ? join(project.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`) : null, issue?.open === false),
    ...(pr?.merged ? (() => { const ticket = mergedTicketFacts(issueId, projectPath, issue); return ticket ? { ticket } : {}; })() : {}),
  };
  return facts;
}

/** Load and derive in one call. The read door every route uses. */
export async function getDerivedIssueState(
  issueId: string,
  deps: IssueStateLoaderDeps = {},
): Promise<DerivedIssueState> {
  return deriveIssueState(await loadIssueStateFacts(issueId, deps));
}

// ─── issue branches ──────────────────────────────────────────────────────────

/** `feature/pan-3917` → `PAN-3917`. Anything else has no issue. */
export function issueIdFromBranch(branch: string | undefined): string | null {
  const match = new RegExp(`^feature/(${RALLY_ID}|[a-z]+-\\d+)$`, 'i').exec(branch ?? '');
  return match?.[1] ? match[1].toUpperCase() : null;
}

// The ready set (`listReadyIssuesForProject`) lives in `ready-set.ts`
// (PAN-4753 WI-4); the server adapter re-exports it.

// `listOpenPullRequestsForProject` (PAN-4597) moved to `project-pr-listing.ts`
// (PAN-5789 WI-2): a polyrepo project's root is a wrapper directory, not a
// git repo, so the read now goes to each writable member repo instead.

// ─── the batch door ──────────────────────────────────────────────────────────

/** PAN-6480: `parkedListedIn`'s match against text the batch read once. */
function issueMatchesParkedText(issueId: string, parkedText: string): boolean {
  if (!parkedText) return false;
  return new RegExp(`\\b${issueId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(parkedText);
}

/**
 * Derive many issues at once. One forge listing per repo (cached), one backend
 * inventory read, one async listing of `.pan/specs/`, `parked.md` and
 * `workspaces/` per batch (PAN-6480), and a git read only for the issues that
 * have no PR — that row is the only one needing `aheadOfMain`.
 *
 * Every board-shaped route uses this. Calling `getDerivedIssueState` in a loop
 * would issue one `gh` and two `git` invocations per issue.
 */
export async function loadIssueStatesForProject(
  projectPath: string,
  issueIds: readonly string[],
  deps: IssueStateLoaderDeps & {
    /**
     * The tracker rows the caller already holds, by upper-cased issue id. A
     * missing (or `null`) entry is unknown — never assumed open.
     */
    readonly issues?: Readonly<Record<string, TrackerIssueFacts | null>>;
    /** The repo's PR listing, null when it could not be read; `readRepoPullRequests` when omitted. */
    readonly listPullRequests?: (projectPath: string) => Promise<readonly GhPrRow[] | null>;
    /** PAN-5310: ids (upper-case) whose merged PR is read one at a time when the listing has none — backfilled issues. For showing only: that there is none can be a day old (PAN-7749). */
    readonly perIssuePrIds?: ReadonlySet<string>;
    /** The per-issue merged-PR read; `readMergedPrForIssue` when omitted. */
    readonly readMergedPr?: (issueId: string, projectPath: string) => Promise<LoadedPr | null>;
  } = {},
): Promise<Map<string, DerivedIssueState>> {
  const now = (deps.now ?? Date.now)();
  const normalizedIds = issueIds.map((raw) => raw.toUpperCase());
  const gitlab = forgeForProject(projectPath) === 'gitlab';
  // PAN-6480: one listing read per member repo for the whole batch.
  // PAN-5791: a GitHub polyrepo project's PRs are read from its member repos, never its wrapper root.
  const githubMembers = !gitlab && isPolyrepoProject(projectPath);
  const prUnread = new Set<string>();
  const prByIssue = gitlab && !deps.readPr
    ? await loadGitLabPrsForIssues(projectPath, normalizedIds, { readMergeRequests: deps.readMergeRequests })
    : githubMembers
      ? await loadGitHubMemberPrsForIssues(projectPath, normalizedIds, GH_ROW_READERS, {
        readPullRequests: deps.readMemberPullRequests,
        mergedReadIds: deps.perIssuePrIds,
        unread: prUnread,
      })
      : new Map<string, LoadedPr>();
  if (!gitlab && !githubMembers) {
    const listed = await (deps.listPullRequests ?? readRepoPullRequests)(projectPath);
    if (!listed && await mayHoldGitHubPullRequests(projectPath)) for (const issueId of normalizedIds) prUnread.add(issueId);
    const rows = listed ?? [];
    // PAN-5279: the same choice the single-issue loader makes for a branch
    // that carries several PRs (an epic's slices).
    const rowsByBranch = new Map<string, { issueId: string; rows: GhPrRow[] }>();
    for (const row of rows) {
      const issueId = issueIdFromBranch(row.headRefName);
      if (!issueId || !row.headRefName) continue;
      const group = rowsByBranch.get(row.headRefName);
      if (group) group.rows.push(row); else rowsByBranch.set(row.headRefName, { issueId, rows: [row] });
    }
    for (const [branch, group] of rowsByBranch) {
      const pr = choosePrForBranch(group.rows, branch);
      if (pr) prByIssue.set(group.issueId, pr);
    }
    // PAN-7003: a branch named by the team's convention carries no issue id Overdeck can read.
    for (const issueId of normalizedIds) {
      const external = externalCheckoutOf(issueId);
      const pr = external ? choosePrForBranch(rows, external.branch) : null;
      if (pr) prByIssue.set(issueId, pr);
    }
    for (const issueId of normalizedIds) if (!prByIssue.has(issueId) && isPartialListing(rows, featureBranchFor(issueId))) prUnread.add(issueId);
  }

  // PAN-6480: one pane index and one async read of parked.md, .pan/specs/ and
  // workspaces/ per batch, instead of O(N×P) scans and O(N) sync reads.
  const { panDir } = getProjectPanPaths(projectPath);
  const [panes, parkedText, promotedSpecIssues, workspaceDirs] = await Promise.all([
    deps.panes ? Promise.resolve(deps.panes) : listPanesWithBackend(now),
    readFile(join(panDir, 'parked.md'), 'utf-8').catch(() => ''),
    listSpecIssues(projectPath),
    readdir(join(projectPath, 'workspaces')).then((entries) => new Set(entries), () => new Set<string>()),
  ]);
  const panesByIssue = new Map<string, BackendPane[]>();
  for (const pane of panes) {
    if (!pane.issue) continue;
    const bucket = panesByIssue.get(pane.issue);
    if (bucket) bucket.push(pane); else panesByIssue.set(pane.issue, [pane]);
  }
  const approvalAtHead = deps.approvalAtHead ?? cachedApprovalAtHead;
  const readWorkStart = deps.readWorkStart ?? readWorkStartFacts;
  const readOutsidePr = deps.readPrOutsidePipeline ?? readPrOutsidePipeline;
  // PAN-4605: one `git worktree list` per batch, and only if an issue qualifies.
  let worktreesPromise: Promise<string> | null = null;
  const listWorktrees = (): Promise<string> => (worktreesPromise ??= gitWorktreeList(projectPath));
  // PAN-7198: one listing of the recorded plans per batch, and only if an issue needs it.
  let recordedPlansPromise: Promise<RecordedPlanLookup> | null = null;
  const recordedPlans = (): Promise<RecordedPlanLookup> => (recordedPlansPromise ??= readRecordedPlans(projectPath));
  const out = new Map<string, DerivedIssueState>();

  // PAN-3969: the default branch read is one batched `for-each-ref` listing
  // for the whole project, kicked off on the first branch-less issue (a batch
  // where every issue has a PR never touches git). PAN-6151: the listing is
  // cached for 5 s per project (`feature-branch-cache.ts`). The
  // `deps.readBranch` seam keeps its per-issue behavior for the tests that
  // inject it.
  let branchMapPromise: Promise<Map<string, DerivedBranchState>> | null = null;
  const readBranchBatched = (_projectPath: string, branch: string): Promise<DerivedBranchState | null> => {
    if (!/^(origin\/)?feature\//.test(branch)) return readBranchWithGit(projectPath, branch); // PAN-7003: the listing holds feature/* only
    branchMapPromise ??= readFeatureBranchesCached(projectPath);
    return branchMapPromise.then((branches) => branches.get(branch) ?? null);
  };

  // PAN-7130: one call for the whole batch, only for ids the listing missed.
  const storedMergedPrs = deps.readStoredMergedPrs
    ? await deps.readStoredMergedPrs(
      projectPath,
      normalizedIds.filter((issueId) => !prByIssue.has(issueId) && mayTakeStoredMerge(deps.issues?.[issueId])),
    )
    : new Map<string, StoredMergedPr>();

  const spanningReaders = memberReaders(deps);
  for (const issueId of normalizedIds) {
    // PAN-6944: one stat per ordinary issue; a spanning issue's PR is its member aggregate's.
    const members = await loadMemberMergeAggregate(issueId, spanningReaders);
    const pr = members ? members.primaryPr : prByIssue.get(issueId)
      ?? storedMergedPrs.get(issueId)?.pr
      ?? (gitlab && deps.readPr
        ? await deps.readPr(issueId, projectPath, featureBranchFor(issueId))
        : !gitlab && !githubMembers && deps.perIssuePrIds?.has(issueId)
          ? await (deps.readMergedPr ?? readMergedPrForIssue)(issueId, projectPath)
          : null);
    const branch = pr
      ? null
      : await (deps.readBranch ?? readBranchBatched)(projectPath, featureBranchFor(issueId));

    const issue = deps.issues?.[issueId] ?? null;
    const issuePanes = panesByIssue.get(issueId) ?? [];
    // PAN-6480: deriveIssueState discards workStart for a closed issue, an issue with a PR, and a live-pane issue.
    const workStartFacts = issue?.open !== false && !pr && !issuePanes.some(isLive)
      ? readWorkStart(issueId, projectPath)
      : null;
    const workStart = workStartFacts ? deriveWorkStart(workStartFacts, now) : undefined;
    const prOutsidePipeline = qualifiesForOutsidePrCheck(issueId, pr)
      ? await readOutsidePr({ issueId, projectPath, prNumber: pr.number, listWorktrees })
      : undefined;
    // PAN-6480: deriveState reads deftPipeline only for an open (unmerged) PR.
    const deftPipeline = pr && !pr.merged ? await (deps.isDeftPipeline ?? isDeftPipelineIssue)(issueId) : false;
    const workspaceDirName = `feature-${issueId.toLowerCase()}`;
    const hasWorkspaceDir = workspaceDirs.has(workspaceDirName);
    const start = await readStartFacts({
      issueId, projectPath, open: issue?.open === true, hasPr: Boolean(pr), hasLivePane: issuePanes.some(isLive), branch,
      readBranch: deps.readBranch ? undefined : readBranchBatched,
      specExists: promotedSpecIssues.has(issueId)
        || (hasWorkspaceDir && await specExistsInWorkspace(join(projectPath, 'workspaces', workspaceDirName), issueId)),
      startMissing: workStart !== undefined,
    });
    const planEvidence = await planEvidenceFor(issueId, projectPath, {
      specExists: start.specExists, hasWorkspaceDir, pastPlanning: isPastPlanning({ pr, panes: issuePanes, branch, issue }),
    }, recordedPlans);
    const facts: IssueStateFacts = {
      issueId,
      issueOpen: issue ? issue.open : null,
      labels: (issue?.labels ?? []).map((label) => label.toLowerCase()),
      parkedListed: issueMatchesParkedText(issueId, parkedText),
      ...start,
      ...(planEvidence ? { planEvidence } : {}),
      panes: issuePanes,
      prMerged: pr?.merged ?? false,
      prUnknown: !pr && (members ? members.prUnknown === true : prUnread.has(issueId)),
      apiError: false,
      now,
      ...(branch ? { branch } : {}),
      ...(pr ? { pr: derivedPr(pr, approvedAtEveryHead(issueId, pr, approvalAtHead) || journalApprovesHead(journalFolder(issueId, projectPath), pr)) } : {}),
      ...(pr && !pr.merged ? { prApprovedAtHead: approvedAtEveryHead(issueId, pr, approvalAtHead) } : {}),
      ...(deps.stuckAfterMs !== undefined ? { stuckAfterMs: deps.stuckAfterMs } : {}),
      operatorDecisionOpen: hasWorkspaceDir && operatorDecisionOpenFor(issueId, projectPath),
      ...((hasWorkspaceDir || externalCheckoutOf(issueId) !== null) && verificationDeferralNeedsYouFor(issueId, projectPath) ? { verificationDeferralNeedsYou: true } : {}),
      ...(hasWorkspaceDir || externalCheckoutOf(issueId) !== null ? mergeRefusalFact(journalFolder(issueId, projectPath), pr) : {}),
      ...(workStart ? { workStart } : {}),
      ...(prOutsidePipeline ? { prOutsidePipeline } : {}),
      ...(deftPipeline ? { deftPipeline: true } : {}),
      ...memberCountFacts(members),
      ...await loadPushFacts(issueId, hasWorkspaceDir ? join(projectPath, 'workspaces', workspaceDirName) : null, issue?.open === false),
      ...(pr?.merged ? (() => { const ticket = mergedTicketFacts(issueId, projectPath, issue); return ticket ? { ticket } : {}; })() : {}),
    };
    out.set(issueId, deriveIssueState(facts));
  }
  return out;
}
