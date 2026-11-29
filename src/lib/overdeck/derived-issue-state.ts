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
 * | planned           | spec file exists                                                  |
 * | working           | a live pane whose `issue` token is this issue, or feature branch ahead of main with no PR |
 * | in-review         | PR open (any review state but changes-requested), or a reviewer pane live |
 * | changes-requested | latest PR review state is `CHANGES_REQUESTED`                     |
 * | ready             | PR approved, checks green, `mergeable` true                       |
 * | merged            | PR merged (never for an open `epic` issue — see below)            |
 * | closed            | issue closed                                                      |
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

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type {
  BackendPane,
  DerivedBranchState,
  DerivedIssueState,
  DerivedPrOutsidePipeline,
  DerivedPrState,
  DerivedWorkStart,
  IssueAttention,
  IssueState,
  PrChecksState,
  PrReviewState,
} from '@overdeck/contracts';

import { hasEpicLabel } from '../backlog/pickup.js';
import { isUnsupported } from '../terminal-backends/types.js';
import type { BackendAgentSnapshot, TerminalBackend } from '../terminal-backends/types.js';
import { createSettledTtlPromiseCache } from '../concurrency.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { findSpecByIssue } from '../xbrief/io.js';
import { findProjectByPath, resolveProjectFromIssueSync } from '../projects.js';
import { gitLabReposInOrder, inferProjectForge, resolveProjectReposForIssue, type ResolvedProjectRepo } from '../project-repos.js';
import { cachedApprovalAtHead } from '../cloister/approval-at-head.js';
import { readOpenOperatorDecision } from '../cloister/operator-decision.js';
import { isDeftPipelineIssue } from '../deft/issue-pipeline.js';
import { deriveWorkStart, readWorkStartFacts, type WorkStartFacts } from './work-start-state.js';
import { pipelineBranchFor, readPrOutsidePipeline } from './pr-outside-pipeline.js';
import { type GhPrRow, listRepoPullRequests, PR_CACHE_TTL_MS, readMergedPullRequestForBranch, readOpenRepoPullRequests } from './pr-listing.js';

export {
  type GhPrRow,
  invalidateRepoPullRequests,
  listRepoPullRequests,
  listRepoPullRequestsStaleOk,
  PR_CACHE_TTL_MS,
  PR_LISTING_MAX_STALE_MS,
  readOpenRepoPullRequests,
  readRepoPullRequests,
} from './pr-listing.js';

const execFileAsync = promisify(execFile);

/** Idle for this long with unpushed commits is `stuck`. */
export const DEFAULT_STUCK_AFTER_MS = 20 * 60_000;

/** Pane text that means the provider, not the agent, is the problem. */
const API_ERROR_PATTERNS = [
  /\b429\b/,
  /rate.?limit/i,
  /overloaded_error/i,
  /api error/i,
  /provider (?:error|failure)/i,
  /upstream connect error/i,
];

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
  /** Live panes carrying this issue's token, from the terminal backend. */
  readonly panes: readonly BackendPane[];
  readonly branch?: DerivedBranchState;
  readonly pr?: DerivedPrState;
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
  /** The workspace journal's read on a post-planning auto-start (PAN-4399), when one exists. */
  readonly workStart?: DerivedWorkStart;
  /** An open PR on the pipeline branch that no pipeline workspace picked up (PAN-4605). */
  readonly prOutsidePipeline?: DerivedPrOutsidePipeline;
  /** PAN-4820: the issue runs on Deft's pipeline, so no Overdeck approval is expected (AD-4). */
  readonly deftPipeline?: boolean;
}

// ─── the pure function ───────────────────────────────────────────────────────

function isLive(pane: BackendPane): boolean {
  return pane.state !== 'exited' && pane.state !== 'done';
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
  if (livePanes.some((pane) => pane.role === 'review' || pane.role === 'test' || pane.role === 'uat')) {
    return 'in-review';
  }

  if (livePanes.length > 0) return 'working';
  // A squash-merged slice leaves its own commits ahead of main, so for a
  // merged-slice epic the branch says nothing about new work.
  if (!mergedSlice && facts.branch && facts.branch.aheadOfMain > 0) return 'working';

  if (facts.labels.includes('parked') || facts.parkedListed) return 'parked';
  if (facts.specExists) return 'planned';
  return 'backlog';
}

function deriveAttention(facts: IssueStateFacts): IssueAttention | undefined {
  const livePanes = facts.panes.filter(isLive);
  // PAN-4383: the agent asked the operator with `pan ask` and waits for the answer.
  if (facts.operatorDecisionOpen === true) return 'needs-you';

  // An unanswered AskUserQuestion or a permission prompt: the backend reports
  // the pane as `blocked`.
  if (livePanes.some((pane) => pane.state === 'blocked')) return 'needs-you';

  if (facts.apiError) return 'api-error';
  if (facts.prOutsidePipeline && facts.issueOpen !== false) return 'pr-outside-pipeline';

  const stuckAfterMs = facts.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS;
  const unpushedWork = facts.branch !== undefined
    && facts.branch.aheadOfMain > 0
    && !facts.branch.pushed;
  if (!unpushedWork) return undefined;
  const idled = livePanes.some((pane) => (
    pane.state === 'idle'
    && pane.stateSince !== undefined
    && facts.now - pane.stateSince > stuckAfterMs
  ));
  return idled ? 'stuck' : undefined;
}

/** The FR-6 table, as a pure function over an extracted snapshot. */
export function deriveIssueState(facts: IssueStateFacts): DerivedIssueState {
  const attention = deriveAttention(facts);
  const derived: { -readonly [K in keyof DerivedIssueState]: DerivedIssueState[K] } = {
    issueId: facts.issueId,
    state: deriveState(facts),
  };
  if (attention) derived.attention = attention;
  if (facts.issueOpen === null) derived.trackerUnknown = true;
  if (facts.pr && isOpenEpicWithMergedSlice(facts)) derived.mergedSlice = { number: facts.pr.number, url: facts.pr.url };
  else if (facts.pr) derived.pr = facts.pr;
  if (facts.branch) derived.branch = facts.branch;
  if (facts.prOutsidePipeline && facts.issueOpen !== false) derived.prOutsidePipeline = facts.prOutsidePipeline;
  // PAN-4399: a post-planning auto-start's journal read only means anything
  // while there is no PR and no live pane already telling the same story,
  // and the issue is still open — a closed issue is never "waiting on you".
  if (facts.issueOpen !== false && !facts.pr && !facts.prMerged && facts.panes.filter(isLive).length === 0 && facts.workStart) {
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
}

/** The tracker's answer for one issue. */
export interface TrackerIssueFacts {
  readonly open: boolean;
  readonly labels: readonly string[];
  /** The tracker's title, when the read carried one. */
  readonly title?: string;
}

/** What a forge read returns: the PR facts plus whether it merged. */
export interface LoadedPr extends DerivedPrState {
  readonly merged: boolean;
  /** The PR's head commit, which the approval answer is keyed by. */
  readonly headSha?: string | null;
  /** The PR's head branch, exactly as the forge reports it. */
  readonly headRef?: string;
  readonly isDraft?: boolean;
}

/** PAN-4605: an open, non-draft PR on exactly the issue's pipeline branch. */
function qualifiesForOutsidePrCheck(issueId: string, pr: LoadedPr | null | undefined): pr is LoadedPr {
  return !!pr && !pr.merged && pr.isDraft !== true && pr.headRef === pipelineBranchFor(issueId);
}

async function gitWorktreeList(projectPath: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: projectPath, encoding: 'utf-8', timeout: 15_000 });
  return stdout;
}

function featureBranchFor(issueId: string): string {
  return `feature/${issueId.toLowerCase()}`;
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

/** `statusCheckRollup` rows → the aggregate check state. */
export function toChecksState(
  rollup: ReadonlyArray<{ status?: string; conclusion?: string | null; state?: string }> | undefined,
): PrChecksState {
  const rows = rollup ?? [];
  if (rows.length === 0) return 'pending';
  if (rows.some((row) => row.conclusion && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(row.conclusion.toUpperCase()))) {
    return 'red';
  }
  // PAN-4589: a commit status (StatusContext) reports `state`, not status/conclusion.
  if (rows.some((row) => ['FAILURE', 'ERROR'].includes((row.state ?? '').toUpperCase()))) return 'red';
  if (rows.some((row) => row.status && row.status.toUpperCase() !== 'COMPLETED')) return 'pending';
  if (rows.some((row) => ['PENDING', 'EXPECTED'].includes((row.state ?? '').toUpperCase()))) return 'pending';
  return 'green';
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
    checks: checksFromGhRow(row),
    mergeable: row.mergeable === 'MERGEABLE' ? true : row.mergeable === 'CONFLICTING' ? false : null,
    merged,
    headSha: row.headRefOid ?? null,
    ...(row.headRefName ? { headRef: row.headRefName } : {}),
    isDraft: row.isDraft === true,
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

async function readPrWithGh(_issueId: string, projectPath: string, branch: string): Promise<LoadedPr | null> {
  return choosePrForBranch(await listRepoPullRequests(projectPath), branch);
}

/** PAN-5310: the per-issue merged-PR read for a backfilled issue the repo listing missed. */
async function readMergedPrForIssue(issueId: string, projectPath: string): Promise<LoadedPr | null> {
  const row = await readMergedPullRequestForBranch(projectPath, featureBranchFor(issueId));
  return row ? prFromGhRow(row) : null;
}

// ─── GitLab ──────────────────────────────────────────────────────────────────

export interface GlabMrRow {
  iid?: number;
  web_url?: string;
  state?: string;
  source_branch?: string;
  draft?: boolean;
  detailed_merge_status?: string;
  merge_status?: string;
  has_conflicts?: boolean;
  head_pipeline?: { status?: string } | null;
  approvals_required?: number;
  approved?: boolean;
  sha?: string;
  /** PAN-4753: read by the merge-train board (titles, recent merges). */
  title?: string;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
}

const cachedRepoMergeRequests = createSettledTtlPromiseCache<string, readonly GlabMrRow[] | null>(PR_CACHE_TTL_MS);

/** GitLab pipeline status → the aggregate check state. */
export function toChecksStateFromPipeline(status: string | undefined): PrChecksState {
  switch ((status ?? '').toLowerCase()) {
    case 'success': case 'manual': case 'skipped': return 'green';
    case 'failed': case 'canceled': return 'red';
    default: return 'pending';
  }
}

export function mrFromGlabRow(row: GlabMrRow): LoadedPr | null {
  if (typeof row.iid !== 'number') return null;
  const state = (row.state ?? '').toLowerCase();
  const merged = state === 'merged';
  if (!merged && state !== 'opened') return null;
  const glabMergeability = (row.detailed_merge_status ?? row.merge_status ?? '').toLowerCase();
  return {
    url: row.web_url ?? '',
    number: row.iid,
    reviewState: row.approved ? 'approved' : (row.approvals_required ?? 0) > 0 ? 'review-requested' : 'none',
    checks: toChecksStateFromPipeline(row.head_pipeline?.status),
    mergeable: row.has_conflicts === true ? false
      : glabMergeability === 'mergeable' || glabMergeability === 'can_be_merged' ? true
      : glabMergeability ? false : null,
    merged,
    headSha: row.sha ?? null,
    ...(row.source_branch ? { headRef: row.source_branch } : {}),
    isDraft: row.draft === true,
  };
}

const MR_PAGE_SIZE = 100;
const MAX_OPEN_MR_PAGES = 20;

/**
 * Every open MR (all pages) plus the newest 100 merged ones. The ready set
 * needs the open side complete: GitLab lists newest first, so one page of
 * `state=all` could hide an older open MR behind newer merged ones (PAN-5320).
 * Throws when a page fails or the open side has more than the page cap.
 */
export async function fetchRepoMergeRequests(
  runApi: (query: string) => Promise<readonly GlabMrRow[]>,
): Promise<GlabMrRow[]> {
  const open: GlabMrRow[] = [];
  for (let page = 1; ; page += 1) {
    if (page > MAX_OPEN_MR_PAGES) throw new Error(`more than ${MAX_OPEN_MR_PAGES * MR_PAGE_SIZE} open MRs`);
    const rows = await runApi(`state=opened&per_page=${MR_PAGE_SIZE}&page=${page}`);
    open.push(...rows);
    if (rows.length < MR_PAGE_SIZE) break;
  }
  const merged = await runApi(`state=merged&order_by=updated_at&per_page=${MR_PAGE_SIZE}`);
  return [...open, ...merged];
}

/** One `glab api` read of the repo's MR listing endpoint; the query follows `?`. */
export type GlabMrListingApi = (projectPath: string, query: string) => Promise<readonly GlabMrRow[]>;

/**
 * PAN-5680: `:fullpath`, not `:id`. glab expands `:id` with an extra API call
 * to look the project up, so every listing page cost two requests against
 * GitLab.com's per-user burst limit (100 a minute on the free plan, shared
 * with every agent's glab). `:fullpath` comes from the git remote, at no cost.
 */
const defaultGlabMrListingApi: GlabMrListingApi = async (projectPath, query) => {
  const { stdout } = await execFileAsync('glab', ['api', `projects/:fullpath/merge_requests?${query}`], {
    cwd: projectPath, encoding: 'utf-8', timeout: 20_000, maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout || '[]') as GlabMrRow[];
};

/** PAN-5680: repos whose listing is failing, so each failure streak logs once. */
const failingMrListings = new Set<string>();

/** The error's own text on one line: execFile's message carries glab's stderr. */
function describeListingError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
}

/**
 * The repo's open and recently merged MRs, or null when a read failed (PAN-4753 WI-4).
 * PAN-5680: the first failure of a streak logs glab's error, and the first
 * success after it logs the recovery, so the cause is in the dashboard log.
 */
export async function readRepoMergeRequests(
  projectPath: string,
  api: GlabMrListingApi = defaultGlabMrListingApi,
): Promise<readonly GlabMrRow[] | null> {
  return cachedRepoMergeRequests(projectPath, async () => {
    try {
      const rows = await fetchRepoMergeRequests((query) => api(projectPath, query));
      if (failingMrListings.delete(projectPath)) console.log(`[mr-listing] ${projectPath}: GitLab MR listing read again`);
      return rows;
    } catch (error) {
      if (!failingMrListings.has(projectPath)) {
        failingMrListings.add(projectPath);
        console.warn(`[mr-listing] ${projectPath}: GitLab MR listing failed: ${describeListingError(error)}`);
      }
      return null;
    }
  });
}

/** The repo's MR listing; empty when the read failed. */
export async function listRepoMergeRequests(projectPath: string): Promise<readonly GlabMrRow[]> {
  return (await readRepoMergeRequests(projectPath)) ?? [];
}

/**
 * Where an issue's MR may live: the project repo, or, for a polyrepo project,
 * each member GitLab repo with its own source branch, in the merge gate's
 * order (`gitLabReposInOrder`). PAN-5680: a polyrepo root is a wrapper
 * directory, not a git repo, so a listing read there always failed and a
 * MYN or Auricle issue never had an MR in its derived state.
 */
export function gitLabMrSources(
  issueId: string,
  projectPath: string,
  branch: string,
  resolveRepos: (issueId: string) => readonly ResolvedProjectRepo[] | null = resolveProjectReposForIssue,
): Array<{ readonly repoPath: string; readonly branch: string }> {
  if (findProjectByPath(projectPath)?.workspace?.type !== 'polyrepo') return [{ repoPath: projectPath, branch }];
  return gitLabReposInOrder(resolveRepos(issueId) ?? []).map((repo) => ({ repoPath: repo.repoPath, branch: repo.sourceBranch }));
}

async function readMrWithGlab(issueId: string, projectPath: string, branch: string): Promise<LoadedPr | null> {
  for (const source of gitLabMrSources(issueId, projectPath, branch)) {
    const rows = await listRepoMergeRequests(source.repoPath);
    const row = rows.find((candidate) => candidate.source_branch === source.branch);
    const mr = row ? mrFromGlabRow(row) : null;
    if (mr) return mr;
  }
  return null;
}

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

function forgeReader(projectPath: string) {
  return forgeForProject(projectPath) === 'gitlab' ? readMrWithGlab : readPrWithGh;
}

async function readBranchWithGit(projectPath: string, branch: string): Promise<DerivedBranchState | null> {
  const run = async (args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd: projectPath, encoding: 'utf-8', timeout: 15_000 });
      return stdout.trim();
    } catch {
      return null;
    }
  };
  const ahead = await run(['rev-list', '--count', `origin/main..${branch}`]);
  if (ahead === null) return null;
  const remote = await run(['rev-parse', '--verify', `origin/${branch}`]);
  const local = await run(['rev-parse', '--verify', branch]);
  return {
    name: branch,
    aheadOfMain: Number.parseInt(ahead, 10) || 0,
    pushed: remote !== null && local !== null && remote === local,
  };
}

/**
 * Every local `feature/*` branch at once, for the batch door: two
 * `git for-each-ref` invocations total instead of up to three git spawns per
 * issue (PAN-3969).
 *
 * `aheadOfMain` is only ever tested as `> 0` (`deriveState`, `deriveAttention`),
 * so membership in `--no-merged=origin/main` is enough — a branch whose tip is
 * reachable from `origin/main` has zero commits ahead, and one whose tip is
 * not has at least one. Members report 1, non-members 0.
 *
 * A branch absent from the map yields `null` from the caller, exactly as
 * `readBranchWithGit` returns `null` when its `rev-list` fails. A failed
 * listing (not a git repo, no `origin/main`) degrades the same way: the empty
 * map, so every issue reads as branch-less rather than crashing the batch.
 */
async function readFeatureBranchesWithGit(projectPath: string): Promise<Map<string, DerivedBranchState>> {
  const run = async (args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd: projectPath, encoding: 'utf-8', timeout: 15_000 });
      return stdout;
    } catch {
      return null;
    }
  };
  const [refsOut, aheadOut] = await Promise.all([
    run(['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads/feature/', 'refs/remotes/origin/feature/']),
    run(['for-each-ref', '--format=%(refname:short)', '--no-merged=origin/main', 'refs/heads/feature/']),
  ]);
  const branches = new Map<string, DerivedBranchState>();
  // `rev-list origin/main..<branch>` fails per issue when `origin/main` is
  // missing, so the per-issue reader reports null for every branch; mirror
  // that here by treating a failed listing as "no branches".
  if (refsOut === null || aheadOut === null) return branches;
  const localSha = new Map<string, string>();
  const remoteSha = new Map<string, string>();
  for (const line of refsOut.split('\n')) {
    const match = /^([0-9a-f]{40}) (\S+)$/.exec(line.trim());
    if (!match) continue;
    const [, sha, ref] = match as unknown as [string, string, string];
    if (ref.startsWith('origin/')) remoteSha.set(ref.slice('origin/'.length), sha);
    else localSha.set(ref, sha);
  }
  const ahead = new Set(
    aheadOut.split('\n').map((line) => line.trim()).filter((line) => line.length > 0),
  );
  for (const [name, local] of localSha) {
    const remote = remoteSha.get(name) ?? null;
    branches.set(name, {
      name,
      aheadOfMain: ahead.has(name) ? 1 : 0,
      pushed: remote !== null && remote === local,
    });
  }
  return branches;
}

/**
 * `<planHome>/.pan/specs/` holds the issue's spec once it is planned. The
 * filename is whatever planning wrote — `PAN-1.xbrief.json`, or the dated
 * `2026-07-28-PAN-1-title.xbrief.json` — so the shared resolver reads the
 * directory rather than guessing two names. Both plan homes are checked: the
 * issue workspace's, where the planning agent writes, and the main checkout's,
 * where the promoted spec lands, so an absent workspace is not "no spec".
 */
export function specExistsFor(issueId: string, projectPath: string): boolean {
  const workspace = join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  return [projectPath, workspace].some((root) => {
    if (findSpecByIssue(root, issueId) !== null) return true;
    const { specsDir } = getProjectPanPaths(root);
    return existsSync(join(specsDir, `${issueId.toLowerCase()}.xbrief.json`))
      || existsSync(join(specsDir, `${issueId.toUpperCase()}.xbrief.json`));
  });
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

function paneLooksLikeApiError(text: string): boolean {
  return API_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The tail of a pane's output, for the `api-error` attention state.
 *
 * Only the tmux fallback can answer today: a tmux pane id IS its session name,
 * so `capture-pane` reads it directly. A Herdr pane needs the adapter's
 * `observe` stream — until then a Herdr pane reports no text and `api-error`
 * simply does not fire for it.
 */
async function readTmuxPaneText(pane: BackendPane): Promise<string> {
  // Only the tmux fallback writes the session name into BOTH `id` and
  // `terminalId`; a Herdr pane's terminalId is its own handle. Matching on the
  // id's shape would shell out to `capture-pane` for a Herdr pane whose
  // adapter happened to reuse a session-like name.
  if (pane.terminalId !== pane.id) return '';
  try {
    const { capturePane } = await import('../tmux.js');
    return await capturePane(pane.id, 40);
  } catch {
    return '';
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
    role: tokens.role ?? 'work',
    harness: tokens.harness ?? 'unknown',
    model: tokens.model ?? 'unknown',
    state: snapshot.state,
    stateSince: previous && previous.state === snapshot.state && previous.stateSince !== undefined
      ? previous.stateSince
      : now,
    terminalId: snapshot.terminalId,
  };
  if (tokens.issue) pane.issue = tokens.issue;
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
  const { createJiraTrackerForIssue, createTracker, createTrackerFromConfig } = await import('../tracker/factory.js');
  const { resolveGitHubIssue, resolveTrackerType } = await import('../tracker-utils.js');
  const { Effect } = await import('effect');

  // PAN-5152: a Jira issue is read from its project's Jira tracker first.
  if (resolveTrackerType(issueId) === 'jira') {
    try {
      const issue = await Effect.runPromise(createJiraTrackerForIssue(issueId).getIssue(issueId));
      return { open: issue.state !== 'closed', labels: issue.labels ?? [], ...(issue.title ? { title: issue.title } : {}) };
    } catch {
      // Jira did not answer; the configured trackers below may.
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
        ? createTracker({ ...trackers.github, type: 'github', owner: gh.owner, repo: gh.repo })
        : createTrackerFromConfig(trackers, type);
      const issue = await Effect.runPromise(tracker.getIssue(issueId));
      return { open: issue.state !== 'closed', labels: issue.labels ?? [], ...(issue.title ? { title: issue.title } : {}) };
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
  const branch = await (deps.readBranch ?? readBranchWithGit)(projectPath, branchName);
  const pr = await (deps.readPr ?? forgeReader(projectPath))(issueId, projectPath, branchName);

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

  const facts: IssueStateFacts = {
    issueId: issueId.toUpperCase(),
    // No tracker answer is `null` — unknown — and never a silent "open".
    issueOpen: issue ? issue.open : null,
    labels: (issue?.labels ?? []).map((label) => label.toLowerCase()),
    parkedListed: parkedListedIn(issueId, projectPath),
    specExists: specExistsFor(issueId, projectPath),
    panes,
    prMerged: pr?.merged ?? false,
    apiError,
    now,
    ...(branch ? { branch } : {}),
    ...(pr ? { pr: { url: pr.url, number: pr.number, reviewState: pr.reviewState, checks: pr.checks, mergeable: pr.mergeable, ...(pr.merged ? { merged: true } : {}) } } : {}),
    ...(pr && !pr.merged ? { prApprovedAtHead: (deps.approvalAtHead ?? cachedApprovalAtHead)(issueId, pr.headSha) === true } : {}),
    ...(deps.stuckAfterMs !== undefined ? { stuckAfterMs: deps.stuckAfterMs } : {}),
    ...(project ? { operatorDecisionOpen: operatorDecisionOpenFor(issueId, project.projectPath) } : {}),
    ...(workStart ? { workStart } : {}),
    ...(prOutsidePipeline ? { prOutsidePipeline } : {}),
    ...((await (deps.isDeftPipeline ?? isDeftPipelineIssue)(issueId)) ? { deftPipeline: true } : {}),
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
  const match = /^feature\/([a-z]+-\d+)$/i.exec(branch ?? '');
  return match?.[1] ? match[1].toUpperCase() : null;
}

// The ready set (`listReadyIssuesForProject`) lives in `ready-set.ts`
// (PAN-4753 WI-4); the server adapter re-exports it.

/**
 * PAN-4597: the project's open, non-draft PRs (GitHub) or MRs (GitLab) by
 * issue, from the same cached listings the board derives from, so the
 * approval refresher sees exactly the heads the board looks up.
 */
export async function listOpenPullRequestsForProject(
  projectPath: string,
): Promise<Array<{ readonly issueId: string; readonly pr: LoadedPr }>> {
  const gitlab = forgeForProject(projectPath) === 'gitlab';
  const rows = gitlab
    ? (await listRepoMergeRequests(projectPath)).map((row) => ({ branch: row.source_branch, draft: row.draft === true, pr: mrFromGlabRow(row) }))
    : ((await readOpenRepoPullRequests(projectPath)) ?? []).map((row) => ({ branch: row.headRefName, draft: row.isDraft === true, pr: prFromGhRow(row) }));
  const open: Array<{ issueId: string; pr: LoadedPr }> = [];
  for (const row of rows) {
    const issueId = issueIdFromBranch(row.branch);
    if (issueId && !row.draft && row.pr && !row.pr.merged) open.push({ issueId, pr: row.pr });
  }
  return open;
}

// ─── the batch door ──────────────────────────────────────────────────────────

/**
 * Derive many issues at once. One forge listing per repo (cached), one backend
 * inventory read, a spec `existsSync` per issue, and a git read only for the
 * issues that have no PR — that row is the only one needing `aheadOfMain`.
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
    /** The repo's PR listing; `listRepoPullRequests` when omitted. */
    readonly listPullRequests?: (projectPath: string) => Promise<readonly GhPrRow[]>;
    /** PAN-5310: ids (upper-case) whose merged PR is read one at a time when the listing has none — backfilled issues. */
    readonly perIssuePrIds?: ReadonlySet<string>;
    /** The per-issue merged-PR read; `readMergedPrForIssue` when omitted. */
    readonly readMergedPr?: (issueId: string, projectPath: string) => Promise<LoadedPr | null>;
  } = {},
): Promise<Map<string, DerivedIssueState>> {
  const now = (deps.now ?? Date.now)();
  const gitlab = forgeForProject(projectPath) === 'gitlab';
  const rows = gitlab ? [] : await (deps.listPullRequests ?? listRepoPullRequests)(projectPath);
  const prByIssue = new Map<string, LoadedPr>();
  if (!gitlab) {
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
  }

  const panes = deps.panes ?? await listPanesWithBackend(now);
  const approvalAtHead = deps.approvalAtHead ?? cachedApprovalAtHead;
  const readWorkStart = deps.readWorkStart ?? readWorkStartFacts;
  const readOutsidePr = deps.readPrOutsidePipeline ?? readPrOutsidePipeline;
  // PAN-4605: one `git worktree list` per batch, and only if an issue qualifies.
  let worktreesPromise: Promise<string> | null = null;
  const listWorktrees = (): Promise<string> => (worktreesPromise ??= gitWorktreeList(projectPath));
  const out = new Map<string, DerivedIssueState>();

  // PAN-3969: the default branch read is one batched `for-each-ref` pair for
  // the whole project, kicked off on the first branch-less issue (a batch
  // where every issue has a PR never touches git). The `deps.readBranch` seam
  // keeps its per-issue behavior for the tests that inject it.
  let branchMapPromise: Promise<Map<string, DerivedBranchState>> | null = null;
  const readBranchBatched = (_projectPath: string, branch: string): Promise<DerivedBranchState | null> => {
    branchMapPromise ??= readFeatureBranchesWithGit(projectPath);
    return branchMapPromise.then((branches) => branches.get(branch) ?? null);
  };

  for (const raw of issueIds) {
    const issueId = raw.toUpperCase();
    const pr = prByIssue.get(issueId)
      ?? (gitlab
        ? await (deps.readPr ?? forgeReader(projectPath))(issueId, projectPath, featureBranchFor(issueId))
        : deps.perIssuePrIds?.has(issueId)
          ? await (deps.readMergedPr ?? readMergedPrForIssue)(issueId, projectPath)
          : null);
    const branch = pr
      ? null
      : await (deps.readBranch ?? readBranchBatched)(projectPath, featureBranchFor(issueId));

    const issue = deps.issues?.[issueId] ?? null;
    const workStartFacts = !pr ? readWorkStart(issueId, projectPath) : null;
    const workStart = workStartFacts ? deriveWorkStart(workStartFacts, now) : undefined;
    const prOutsidePipeline = qualifiesForOutsidePrCheck(issueId, pr)
      ? await readOutsidePr({ issueId, projectPath, prNumber: pr.number, listWorktrees })
      : undefined;
    const facts: IssueStateFacts = {
      issueId,
      issueOpen: issue ? issue.open : null,
      labels: (issue?.labels ?? []).map((label) => label.toLowerCase()),
      parkedListed: parkedListedIn(issueId, projectPath),
      specExists: specExistsFor(issueId, projectPath),
      panes: panes.filter((pane) => pane.issue === issueId),
      prMerged: pr?.merged ?? false,
      apiError: false,
      now,
      ...(branch ? { branch } : {}),
      ...(pr ? { pr: { url: pr.url, number: pr.number, reviewState: pr.reviewState, checks: pr.checks, mergeable: pr.mergeable, ...(pr.merged ? { merged: true } : {}) } } : {}),
      ...(pr && !pr.merged ? { prApprovedAtHead: approvalAtHead(issueId, pr.headSha) === true } : {}),
      ...(deps.stuckAfterMs !== undefined ? { stuckAfterMs: deps.stuckAfterMs } : {}),
      operatorDecisionOpen: operatorDecisionOpenFor(issueId, projectPath),
      ...(workStart ? { workStart } : {}),
      ...(prOutsidePipeline ? { prOutsidePipeline } : {}),
      ...((await (deps.isDeftPipeline ?? isDeftPipelineIssue)(issueId)) ? { deftPipeline: true } : {}),
    };
    out.set(issueId, deriveIssueState(facts));
  }
  return out;
}
