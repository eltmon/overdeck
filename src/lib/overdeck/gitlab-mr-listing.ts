/**
 * The GitLab MR listing (PAN-4753 WI-4, PAN-5320, PAN-5680), split out of
 * `derived-issue-state.ts`, which re-exports it.
 *
 * One cached `glab api` listing per repo path feeds the ready set
 * (`ready-set.ts`) and the derived state's MR read. A polyrepo issue's MR is
 * read from its member repos (`gitLabMrSources`), never from the polyrepo
 * root, which is a wrapper directory and not a git repo.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { DerivedPrState, PrChecksState } from '@overdeck/contracts';

import { createSettledTtlPromiseCache } from '../concurrency.js';
import { findProjectByPath } from '../projects.js';
import { gitLabReposInOrder, resolveProjectReposForIssue, type ResolvedProjectRepo } from '../project-repos.js';
import { PR_CACHE_TTL_MS } from './pr-listing.js';

const execFileAsync = promisify(execFile);

/** What a forge read returns: the PR facts plus whether it merged. */
export interface LoadedPr extends DerivedPrState {
  readonly merged: boolean;
  /** The PR's head commit, which the approval answer is keyed by. */
  readonly headSha?: string | null;
  /** The PR's head branch, exactly as the forge reports it. */
  readonly headRef?: string;
  readonly isDraft?: boolean;
}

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

/**
 * The issue's MR on its branch: the first open one across the sources, else
 * the first merged one. Each repo's listing already puts open rows first;
 * this applies the same rule across repos. A polyrepo merge that stopped
 * partway leaves one member MR merged and another open, and the issue is not
 * merged until the open one lands (review of PAN-5680): reading the merged
 * one first would derive `merged` and refuse the retry "Already merged".
 * A member whose listing failed rules out the merged fallback (CodeRabbit).
 */
export async function readMrWithGlab(issueId: string, projectPath: string, branch: string): Promise<LoadedPr | null> {
  let merged: LoadedPr | null = null;
  // An unread member could hold the open MR, so a merged one alone is not
  // proof the issue merged: with a failed read, report no MR (unknown).
  let unread = false;
  for (const source of gitLabMrSources(issueId, projectPath, branch)) {
    const rows = await readRepoMergeRequests(source.repoPath);
    if (rows === null) {
      unread = true;
      continue;
    }
    for (const row of rows) {
      if (row.source_branch !== source.branch) continue;
      const mr = mrFromGlabRow(row);
      if (!mr) continue;
      if (!mr.merged) return mr;
      merged ??= mr;
    }
  }
  return unread ? null : merged;
}
