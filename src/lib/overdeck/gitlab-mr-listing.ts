/**
 * The GitLab MR listing (PAN-4753 WI-4, PAN-5320, PAN-5680), split out of
 * `derived-issue-state.ts`, which re-exports it.
 *
 * One cached `glab api` listing per repo path feeds the ready set
 * (`ready-set.ts`) and the derived state's MR read. A polyrepo issue's MR is
 * read from its member repos (`gitLabMrSources`), never from the polyrepo
 * root, which is a wrapper directory and not a git repo.
 * PAN-6480: `readRepoMergeRequestsStaleOk` serves the last listing for up to
 * two minutes while one refresh runs. `loadGitLabPrsForIssues` resolves a
 * whole batch of issues from one listing read per member repo.
 * PAN-7684: for a repo whose project rests both take the last listing, however
 * old. `readRepoMergeRequests` itself always reads, because merges decide by it.
 */
import type { DerivedPrChecksState, DerivedPrState, PrChecksState } from '@overdeck/contracts';

import { checksPass } from '../cloister/member-ci.js';
import { gitLabMergeable } from '../cloister/gitlab-merge-status.js';
import { createSettledTtlPromiseCache, withConcurrencyLimit } from '../concurrency.js';
import { isDeliberate } from '../network/network-call.js';
import { findProjectByPath } from '../projects.js';
import { folderStaysLocal } from '../projects/stays-local.js';
import { isPathResting } from '../projects/resting-issue.js';
import { gitLabReposInOrder, resolveProjectReposForIssue, type ResolvedProjectRepo } from '../project-repos.js';
import { PR_CACHE_TTL_MS, PR_LISTING_MAX_STALE_MS } from './pr-listing.js';
import { keptGitLabMrFacts, readCachedGitLabMrFacts, type GitLabMrFactsReader } from './gitlab-mr-facts-cache.js';
import {
  _resetGitLabMrRowsForTests,
  defaultGlabMrListingApi,
  type GlabMrListingApi,
  type GlabMrRow,
  listOpenRepoMergeRequests,
  listRecentMergedRepoMergeRequests,
} from './gitlab-mr-rows.js';

export { fetchOpenMergeRequests, type GlabMrListingApi, type GlabMrRow } from './gitlab-mr-rows.js';

/** What a forge read returns: the PR facts plus whether it merged. */
export interface LoadedPr extends DerivedPrState {
  readonly merged: boolean;
  /** The PR's head commit, which the approval answer is keyed by. */
  readonly headSha?: string | null;
  /** The PR's head branch, exactly as the forge reports it. */
  readonly headRef?: string;
  readonly isDraft?: boolean;
  /**
   * PAN-5791, #6818: set when this is an issue's open member PRs or MRs
   * combined into one: every writable member's head, `headSha` (the first
   * member's) included. The issue is approved at head only when every one is.
   * #6832: each with its own URL, since two members can share a head.
   */
  readonly openHeads?: ReadonlyArray<Pick<LoadedPr, 'headSha' | 'url'>>;
}

/** Shares one read in flight and keeps a failure for a while; `gitlab-mr-rows.ts` caches the rows themselves. */
const cachedRepoMergeRequests = createSettledTtlPromiseCache<string, readonly GlabMrRow[] | null>(
  PR_CACHE_TTL_MS, () => Date.now(), (rows) => (rows === null ? PR_CACHE_TTL_MS : 0),
  // Above the two listings' own limits and a merge's three-minute wait for GitLab's rate limit.
  { step: 'MR listing', onLimit: () => null },
);

/** PAN-6480: the last settled non-null listing per repo, for the stale-while-revalidate read. */
const lastRepoMergeRequests = new Map<string, { readonly rows: readonly GlabMrRow[]; readonly settledAt: number }>();

/** PAN-6480: how many issues' own-facts reads (`combineOpenMrs`) run at once in a batch. */
const OPEN_MR_FACTS_CONCURRENCY = 6;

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
  return {
    url: row.web_url ?? '',
    number: row.iid,
    reviewState: row.approved ? 'approved' : (row.approvals_required ?? 0) > 0 ? 'review-requested' : 'none',
    checks: toChecksStateFromPipeline(row.head_pipeline?.status),
    mergeable: gitLabMergeable(row),
    merged,
    headSha: row.sha ?? null,
    ...(row.source_branch ? { headRef: row.source_branch } : {}),
    isDraft: row.draft === true,
  };
}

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
  if (folderStaysLocal(projectPath)) return []; // PAN-8021
  return cachedRepoMergeRequests(projectPath, async () => {
    try {
      // The open side first: an MR that left it makes the merged side read again.
      const open = await listOpenRepoMergeRequests(projectPath, api);
      const rows = [...open, ...await listRecentMergedRepoMergeRequests(projectPath, api)];
      if (failingMrListings.delete(projectPath)) console.log(`[mr-listing] ${projectPath}: GitLab MR listing read again`);
      lastRepoMergeRequests.set(projectPath, { rows, settledAt: Date.now() });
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

/** The repo is not asked now: its project rests, and no person wants to know. */
const isLeftAlone = (repoPath: string): boolean => isPathResting(repoPath) && !isDeliberate();
const restingListing = (repoPath: string): readonly GlabMrRow[] | null => (isLeftAlone(repoPath) ? peekRepoMergeRequests(repoPath) : null);

/** PAN-7353: the rows of the last settled listing, or null when none has settled. No I/O. */
export function peekRepoMergeRequests(projectPath: string): readonly GlabMrRow[] | null {
  return lastRepoMergeRequests.get(projectPath)?.rows ?? null;
}

/** The repo's MR listing; empty when the read failed. */
export async function listRepoMergeRequests(projectPath: string): Promise<readonly GlabMrRow[]> {
  return (await readRepoMergeRequests(projectPath)) ?? [];
}

/**
 * Stale-while-revalidate wrapper over `readRepoMergeRequests` (PAN-6480):
 * mirrors `listRepoPullRequestsStaleOk` so board and agent reads never block
 * on `glab` while a settled listing younger than `maxStaleMs` exists.
 */
export async function readRepoMergeRequestsStaleOk(
  projectPath: string,
  maxStaleMs: number = PR_LISTING_MAX_STALE_MS,
  api: GlabMrListingApi = defaultGlabMrListingApi,
): Promise<readonly GlabMrRow[] | null> {
  const resting = restingListing(projectPath);
  if (resting) return resting;
  const fresh = readRepoMergeRequests(projectPath, api);
  const last = lastRepoMergeRequests.get(projectPath);
  if (!last || Date.now() - last.settledAt > maxStaleMs) return fresh;
  void fresh.catch(() => {});
  return last.rows;
}

/** Test seam: drop cached GitLab MR listings and SWR snapshots. */
export function _resetGitLabMrListingCacheForTests(): void {
  cachedRepoMergeRequests.invalidate(undefined, { includeInFlight: true });
  _resetGitLabMrRowsForTests();
  lastRepoMergeRequests.clear();
  failingMrListings.clear();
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
): Array<{ readonly repoPath: string; readonly branch: string; readonly ciNone?: boolean; readonly readOnly?: boolean }> {
  if (findProjectByPath(projectPath)?.workspace?.type !== 'polyrepo') return [{ repoPath: projectPath, branch }];
  return gitLabReposInOrder(resolveRepos(issueId) ?? []).map((repo) => ({
    repoPath: repo.repoPath,
    branch: repo.sourceBranch,
    ...(repo.ciNone ? { ciNone: true } : {}),
    ...(repo.required ? {} : { readOnly: true }),
  }));
}

/**
 * The open member heads whose approval the issue's `ready` needs: the writable
 * members', which are the ones the ready set and the approval refresher read.
 * An issue open only in read-only members keeps those heads.
 */
export function approvalHeads(
  open: ReadonlyArray<{ readonly pr: LoadedPr; readonly readOnly?: boolean }>,
): NonNullable<LoadedPr['openHeads']> {
  const writable = open.filter((member) => !member.readOnly);
  return (writable.length > 0 ? writable : open).map(({ pr }) => ({ headSha: pr.headSha, url: pr.url }));
}

/** An open MR from one source, with what its own facts read needs. */
interface OpenMr {
  readonly pr: LoadedPr;
  readonly row: GlabMrRow;
  readonly repoPath: string;
  readonly ciNone?: boolean;
  readonly readOnly?: boolean;
}

const CHECKS_RANK: Record<DerivedPrChecksState, number> = { green: 0, pending: 1, unknown: 2, red: 3 };

/**
 * #5792: the MR's checks and mergeability from its own facts. GitLab's list
 * rows carry no `head_pipeline`, so the row alone always read `pending`, and
 * every GitLab issue showed "Checks running" and could never derive `ready`.
 * The pipeline and mergeability belong to the MR's head, so they are safe to
 * take from the facts read. The approval is not: GitLab keeps an approval
 * across a push unless the project resets it, so `reviewState` stays the
 * listing's; derived `ready` uses the merge gate's own answer for the head.
 * A failed read, or one that saw a newer head, keeps the row's values.
 */
async function withOwnFacts(issueId: string, mr: OpenMr, readFacts?: GitLabMrFactsReader): Promise<{ checks: DerivedPrChecksState; mergeable: boolean | null }> {
  const fallback = { checks: mr.pr.checks, mergeable: mr.pr.mergeable };
  let facts;
  try {
    facts = (isLeftAlone(mr.repoPath) ? keptGitLabMrFacts(mr.repoPath, mr.row) : null)
      ?? await readCachedGitLabMrFacts(mr.repoPath, issueId, mr.row, readFacts);
  } catch {
    return fallback;
  }
  if (facts.error) return fallback;
  if (facts.headSha && mr.row.sha && facts.headSha.toLowerCase() !== mr.row.sha.toLowerCase()) return fallback;
  const checks: PrChecksState = checksPass({ checks: facts.checks, ciNone: mr.ciNone })
    ? 'green'
    : facts.checks === 'red' ? 'red' : 'pending';
  return { checks, mergeable: facts.mergeable };
}

/**
 * The issue's open MRs as one PR: the first one's identity, the worst checks
 * across them, and mergeable only when every one is. A polyrepo issue is not
 * green until every member MR is (the ready set's rule, `ready-set.ts`).
 * `openHeads` carries every writable member's head (#6818): the merge
 * gate's approval answer is kept per head, so the first MR's says nothing
 * about the others. `unread` (#6830): a writable member's listing failed, so
 * its MR's mergeability is unknown and the issue never derives `ready`.
 */
async function combineOpenMrs(issueId: string, open: readonly OpenMr[], unread: boolean, readFacts?: GitLabMrFactsReader): Promise<LoadedPr> {
  const own = await Promise.all(open.map((mr) => withOwnFacts(issueId, mr, readFacts)));
  const checks = own.reduce<DerivedPrChecksState>((worst, next) => (CHECKS_RANK[next.checks] > CHECKS_RANK[worst] ? next.checks : worst), 'green');
  const mergeable = own.some((next) => next.mergeable === false)
    ? false
    : unread || own.some((next) => next.mergeable === null) ? null : true;
  return { ...open[0]!.pr, checks, mergeable, openHeads: approvalHeads(open) };
}

/**
 * The issue's MR on its branch: its open MRs across the sources combined
 * into one (`combineOpenMrs`, #5792: checks and mergeability from each MR's
 * own facts), else the first merged one. Each repo's listing already puts open rows first;
 * this applies the same rule across repos. A polyrepo merge that stopped
 * partway leaves one member MR merged and another open, and the issue is not
 * merged until the open one lands (review of PAN-5680): reading the merged
 * one first would derive `merged` and refuse the retry "Already merged".
 * A member whose listing failed rules out the merged fallback (CodeRabbit).
 */
export async function readMrWithGlab(
  issueId: string,
  projectPath: string,
  branch: string,
  readFacts?: GitLabMrFactsReader,
): Promise<LoadedPr | null> {
  let merged: LoadedPr | null = null;
  // An unread member could hold the open MR, so a merged one alone is not
  // proof the issue merged: with a failed read, report no MR (unknown).
  let unread = false;
  let unreadWritable = false;
  const open: OpenMr[] = [];
  for (const source of gitLabMrSources(issueId, projectPath, branch)) {
    const rows = await readRepoMergeRequests(source.repoPath);
    if (rows === null) {
      unread = true;
      if (!source.readOnly) unreadWritable = true;
      continue;
    }
    for (const row of rows) {
      if (row.source_branch !== source.branch) continue;
      const mr = mrFromGlabRow(row);
      if (!mr) continue;
      if (!mr.merged) {
        open.push({ pr: mr, row, repoPath: source.repoPath, ciNone: source.ciNone, readOnly: source.readOnly });
        break;
      }
      merged ??= mr;
    }
  }
  if (open.length > 0) return combineOpenMrs(issueId, open, unreadWritable, readFacts);
  return unread ? null : merged;
}

/**
 * PAN-6480: resolve GitLab MRs for a batch of issues with one cached listing
 * read per unique member repo (in parallel), rows indexed by `source_branch`.
 * `combineOpenMrs` (bounded) runs only for issues that have an open MR.
 * Applies `readMrWithGlab`'s rules: open MRs win over merged ones across
 * repos, an unread member rules out the merged fallback, and an unread
 * writable one leaves the open MRs' mergeability unknown (#6830).
 */
export async function loadGitLabPrsForIssues(
  projectPath: string,
  issueIds: readonly string[],
  options: {
    readonly readMergeRequests?: (repoPath: string) => Promise<readonly GlabMrRow[] | null>;
    readonly readFacts?: GitLabMrFactsReader;
    readonly resolveRepos?: (issueId: string) => readonly ResolvedProjectRepo[] | null;
  } = {},
): Promise<Map<string, LoadedPr>> {
  const out = new Map<string, LoadedPr>();
  if (issueIds.length === 0) return out;

  const sourcesByIssue = new Map<string, ReturnType<typeof gitLabMrSources>>();
  const uniqueRepoPaths = new Set<string>();
  for (const raw of issueIds) {
    const issueId = raw.toUpperCase();
    if (sourcesByIssue.has(issueId)) continue;
    const sources = gitLabMrSources(issueId, projectPath, `feature/${issueId.toLowerCase()}`, options.resolveRepos);
    sourcesByIssue.set(issueId, sources);
    for (const source of sources) uniqueRepoPaths.add(source.repoPath);
  }

  const readListing = options.readMergeRequests ?? (async (repoPath: string) => restingListing(repoPath) ?? readRepoMergeRequests(repoPath));
  const indexedByRepo = new Map<string, Map<string, GlabMrRow[]>>();
  await Promise.all([...uniqueRepoPaths].map(async (repoPath) => {
    const rows = await readListing(repoPath);
    if (rows === null) return;
    const byBranch = new Map<string, GlabMrRow[]>();
    for (const row of rows) {
      if (!row.source_branch) continue;
      const bucket = byBranch.get(row.source_branch);
      if (bucket) bucket.push(row); else byBranch.set(row.source_branch, [row]);
    }
    indexedByRepo.set(repoPath, byBranch);
  }));

  const openIssues: Array<{ issueId: string; open: OpenMr[]; unreadWritable: boolean }> = [];
  for (const [issueId, sources] of sourcesByIssue) {
    let merged: LoadedPr | null = null;
    let unread = false;
    let unreadWritable = false;
    const open: OpenMr[] = [];
    for (const source of sources) {
      const byBranch = indexedByRepo.get(source.repoPath);
      if (!byBranch) {
        unread = true;
        if (!source.readOnly) unreadWritable = true;
        continue;
      }
      for (const row of byBranch.get(source.branch) ?? []) {
        const mr = mrFromGlabRow(row);
        if (!mr) continue;
        if (!mr.merged) {
          open.push({ pr: mr, row, repoPath: source.repoPath, ciNone: source.ciNone, readOnly: source.readOnly });
          break;
        }
        merged ??= mr;
      }
    }
    if (open.length > 0) openIssues.push({ issueId, open, unreadWritable });
    else if (!unread && merged) out.set(issueId, merged);
  }

  await withConcurrencyLimit(openIssues.map(({ issueId, open, unreadWritable }) => async () => {
    out.set(issueId, await combineOpenMrs(issueId, open, unreadWritable, options.readFacts));
  }), OPEN_MR_FACTS_CONCURRENCY);
  return out;
}
