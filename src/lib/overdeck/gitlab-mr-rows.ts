/**
 * A GitLab repo's MR rows, read once for every caller in the process
 * (PAN-5824, split out of `gitlab-mr-listing.ts`, which re-exports the types).
 *
 * The open listing is cached for 30 seconds per repo path. The ready set, the
 * derived state, the merge gate's PR facts, pipeline membership and agent GC
 * all read it, so they cost one request between them instead of one each.
 *
 * The newest 100 merged MRs change only when an MR leaves the open listing, so
 * they are read again then, and otherwise every five minutes. An MR that is
 * merging is in neither listing (`locked`), so for two minutes after one
 * leaves, the merged page keeps the 30-second life.
 * PAN-6908: every repo is first read together, so the five-minute reads take
 * turns, one every 30 seconds. A repo waiting for its turn answers from its
 * last page, which is never older than ten minutes.
 *
 * A failed read throws and is never cached: it must not look like "no MR".
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { createSettledTtlPromiseCache } from '../concurrency.js';
import { withDefaultGitHubCaller } from '../github-quota/caller-context.js';
import { ownProjectMergeRequests } from '../pr-head-repository.js';
import { gitLabCall, retryGitLabRefusals, withoutGitLabWait } from '../gitlab-quota/gate.js';
import { tryGitLabRepoApi } from './gitlab-http-client.js';

const execFileAsync = promisify(execFile);

export interface GlabMrRow {
  iid?: number;
  web_url?: string;
  state?: string;
  source_branch?: string;
  /** A fork's MR has another source project, or null once the fork is deleted; the listings leave it out (PAN-6285). */
  source_project_id?: number | null;
  target_project_id?: number | null;
  target_branch?: string;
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
  /** GitLab skips this change when the MR was updated in the last minute (PAN-6908). */
  updated_at?: string;
}

const MR_PAGE_SIZE = 100;
const MAX_OPEN_MR_PAGES = 20;
const LISTING_TTL_MS = 30_000;
const MERGED_IDLE_TTL_MS = 5 * 60_000;
const MERGED_IDLE_SPACING_MS = 30_000;
const AFTER_DEPARTURE_MS = 2 * 60_000;

/** One `glab api` read of the repo's MR listing endpoint; the query follows `?`. */
export type GlabMrListingApi = (projectPath: string, query: string) => Promise<readonly GlabMrRow[]>;

/**
 * PAN-5680: `:fullpath`, not `:id`. glab expands `:id` with an extra API call
 * to look the project up, so every listing page cost two requests against
 * GitLab.com's per-user burst limit (100 a minute on the free plan, shared
 * with every agent's glab). `:fullpath` comes from the git remote, at no cost.
 * PAN-6442: one direct REST request first (gitlab-http-client.ts); glab runs only when it is not used.
 * PAN-5824: a read nobody named is a background read, which yields to merges and verdicts.
 */
export const defaultGlabMrListingApi: GlabMrListingApi = (projectPath, query) => withDefaultGitHubCaller('pr-cache', async () => {
  const direct = await tryGitLabRepoApi<GlabMrRow[]>(projectPath, (p) => `projects/${p}/merge_requests?${query}`);
  if (direct.used) return direct.data;
  const { stdout } = await gitLabCall({ op: 'GET merge_requests' }, () => execFileAsync('glab', ['api', `projects/:fullpath/merge_requests?${query}`], {
    cwd: projectPath, encoding: 'utf-8', timeout: 20_000, maxBuffer: 16 * 1024 * 1024,
  }));
  return JSON.parse(stdout || '[]') as GlabMrRow[];
});

/**
 * Every open MR, all pages. The ready set needs the open side complete: GitLab
 * lists newest first, so one page of `state=all` could hide an older open MR
 * behind newer merged ones (PAN-5320). Throws when a page fails or the open
 * side has more than the page cap.
 */
export async function fetchOpenMergeRequests(runApi: (query: string) => Promise<readonly GlabMrRow[]>): Promise<GlabMrRow[]> {
  const open: GlabMrRow[] = [];
  for (let page = 1; ; page += 1) {
    if (page > MAX_OPEN_MR_PAGES) throw new Error(`more than ${MAX_OPEN_MR_PAGES * MR_PAGE_SIZE} open MRs`);
    const rows = await runApi(`state=opened&per_page=${MR_PAGE_SIZE}&page=${page}`);
    if (!Array.isArray(rows)) throw new Error(`expected an array of MRs from GitLab, got ${typeof rows}`);
    open.push(...ownProjectMergeRequests(rows));
    if (rows.length < MR_PAGE_SIZE) return open;
  }
}

/**
 * PAN-7164: how long one shared listing read may run. It throws then, like any
 * failed read. Several pages of 100 fit; one page stops after 45 s at most.
 */
const LISTING_LIMIT_MS = 60_000;
const openListings = createSettledTtlPromiseCache<string, readonly GlabMrRow[]>(
  LISTING_TTL_MS, () => Date.now(), undefined, { step: 'open MR listing', limitMs: LISTING_LIMIT_MS },
);
const mergedListings = createSettledTtlPromiseCache<string, { readonly rows: readonly GlabMrRow[]; readonly ttlMs: number }>(
  LISTING_TTL_MS, () => Date.now(), (entry) => entry.ttlMs, { step: 'merged MR listing', limitMs: LISTING_LIMIT_MS },
);
interface OpenSnapshot {
  readonly rows: ReadonlyMap<number, GlabMrRow>;
  readonly readAt: number;
  readonly departedAt: number;
}
/** The open MRs last seen per repo, when they were read, and when one last left that listing. */
const lastOpen = new Map<string, OpenSnapshot>();

function noteOpenRows(projectPath: string, listed: readonly GlabMrRow[]): void {
  const rows = new Map(listed.flatMap((row) => (typeof row.iid === 'number' ? [[row.iid, row] as const] : [])));
  const previous = lastOpen.get(projectPath);
  const departed = previous !== undefined && [...previous.rows.keys()].some((iid) => !rows.has(iid));
  if (departed) mergedListings.invalidate(projectPath, { includeInFlight: true });
  const readAt = Date.now();
  lastOpen.set(projectPath, { rows, readAt, departedAt: departed ? readAt : previous?.departedAt ?? 0 });
}

/** The MR's row in the last open listing this process read, and when. Sends nothing. */
export function lastOpenMergeRequest(projectPath: string, iid: number): { readonly row: GlabMrRow; readonly readAt: number } | undefined {
  const snapshot = lastOpen.get(projectPath);
  const row = snapshot?.rows.get(iid);
  return snapshot && row ? { row, readAt: snapshot.readAt } : undefined;
}

/** The repo's open MRs, at most 30 seconds old. Throws when they could not be read. */
export function listOpenRepoMergeRequests(
  projectPath: string,
  api: GlabMrListingApi = defaultGlabMrListingApi,
): Promise<readonly GlabMrRow[]> {
  return retryGitLabRefusals(() => openListings(projectPath, () => withoutGitLabWait(async () => {
    const rows = await fetchOpenMergeRequests((query) => api(projectPath, query));
    noteOpenRows(projectPath, rows);
    return rows;
  })));
}

/** The last merged page read per repo, and when any repo last used the idle turn (PAN-6908). */
const lastMerged = new Map<string, { readonly rows: readonly GlabMrRow[]; readonly readAt: number }>();
let lastIdleMergedReadAt = 0;

/** An MR left the repo's open listing in the last two minutes, so it may be merging. */
function departedRecently(projectPath: string): boolean {
  return Date.now() - (lastOpen.get(projectPath)?.departedAt ?? 0) < AFTER_DEPARTURE_MS;
}

/** The kept merged page while this repo waits for its turn; undefined when it may read (and then takes the turn). */
function mergedRowsUntilTurn(projectPath: string): readonly GlabMrRow[] | undefined {
  const kept = lastMerged.get(projectPath);
  const now = Date.now();
  const age = kept ? now - kept.readAt : 0;
  if (!kept || age < MERGED_IDLE_TTL_MS || age >= 2 * MERGED_IDLE_TTL_MS || departedRecently(projectPath)) return undefined;
  if (now - lastIdleMergedReadAt < MERGED_IDLE_SPACING_MS) return kept.rows;
  lastIdleMergedReadAt = now;
  return undefined;
}

/**
 * The repo's newest 100 merged MRs, at most ten minutes old. Throws when they
 * could not be read.
 */
export async function listRecentMergedRepoMergeRequests(
  projectPath: string,
  api: GlabMrListingApi = defaultGlabMrListingApi,
): Promise<readonly GlabMrRow[]> {
  const kept = mergedRowsUntilTurn(projectPath);
  if (kept) return kept;
  const entry = await retryGitLabRefusals(() => mergedListings(projectPath, () => withoutGitLabWait(async () => {
    const rows = ownProjectMergeRequests(await api(projectPath, `state=merged&order_by=updated_at&per_page=${MR_PAGE_SIZE}`));
    lastMerged.set(projectPath, { rows, readAt: Date.now() });
    return { rows, ttlMs: departedRecently(projectPath) ? LISTING_TTL_MS : MERGED_IDLE_TTL_MS };
  })));
  return entry.rows;
}

/** Test seam: drop both cached listings. */
export function _resetGitLabMrRowsForTests(): void {
  openListings.invalidate(undefined, { includeInFlight: true });
  mergedListings.invalidate(undefined, { includeInFlight: true });
  lastOpen.clear();
  lastMerged.clear();
  lastIdleMergedReadAt = 0;
}
