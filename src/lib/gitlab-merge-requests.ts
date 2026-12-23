import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSettledTtlPromiseCache } from './concurrency.js';
import { gitLabCall } from './gitlab-quota/gate.js';
import { ownProjectMergeRequests } from './pr-head-repository.js';
import { type GlabMrRow, listOpenRepoMergeRequests, listRecentMergedRepoMergeRequests } from './overdeck/gitlab-mr-rows.js';

const execFileAsync = promisify(execFile);

export interface GitLabMergeRequestRow {
  iid?: number;
  title?: string;
  web_url?: string;
  state?: string;
  source_branch: string;
  target_branch?: string;
  sha?: string;
  draft?: boolean;
  source_project_id?: number | null;
  target_project_id?: number | null;
}

const MERGED_MR_CACHE_TTL_MS = 30_000;
// Cache stores repoPath -> the set of source branches with at least one merged MR.
const cachedMergedSourceBranches = createSettledTtlPromiseCache<string, Set<string>>(MERGED_MR_CACHE_TTL_MS);
const MERGED_PAGE_SIZE = 100;

/** The merged MRs seen in one repo. A merged MR stays merged, so nothing leaves it. */
interface MergedSeen {
  readonly branches: Set<string>;
  readonly iids: Set<number>;
}
const mergedSeen = new Map<string, MergedSeen>();

function addMerged(seen: MergedSeen, rows: readonly Pick<GlabMrRow, 'iid' | 'source_branch'>[]): void {
  for (const row of rows) {
    if (row.source_branch) seen.branches.add(row.source_branch);
    if (row.iid !== undefined) seen.iids.add(row.iid);
  }
}

/**
 * Runner function type for executing glab commands.
 * @param args - Command arguments (e.g., ['mr', 'list', ...])
 * @param cwd - Working directory where glab should execute
 * @returns stdout from the command
 */
export type GitLabRunner = (args: string[], cwd: string) => Promise<string>;

/**
 * Default glab runner using child_process.execFile
 */
async function defaultGitLabRunner(args: string[], cwd: string): Promise<string> {
  const { stdout } = await gitLabCall({ op: 'mr list --merged', fallbackCaller: 'pipeline-membership' }, () => execFileAsync('glab', args, {
    encoding: 'utf-8',
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    cwd,
  }));
  return stdout;
}

/**
 * The repo's open merge requests that name a source branch, from the listing
 * every other reader shares (PAN-5824). Throws when it could not be read.
 */
export async function listOpenGitLabMergeRequests(repoPath: string): Promise<GitLabMergeRequestRow[]> {
  const rows = await listOpenRepoMergeRequests(repoPath);
  return rows.flatMap((row) => (row.source_branch ? [{ ...row, source_branch: row.source_branch }] : []));
}

/** Every merged MR of the repo, all pages. */
async function readAllMergedPages(repoPath: string, runner: GitLabRunner): Promise<MergedSeen> {
  const seen: MergedSeen = { branches: new Set(), iids: new Set() };
  for (let page = 1; ; page += 1) {
    const stdout = await runner(
      ['mr', 'list', '--merged', '--output', 'json', '--per-page', String(MERGED_PAGE_SIZE), '--page', String(page)],
      repoPath,
    );
    if (!stdout.trim()) return seen; // Empty page signals end of results
    const rows = JSON.parse(stdout) as GitLabMergeRequestRow[];
    if (!Array.isArray(rows)) throw new Error(`Expected array from glab mr list, got ${typeof rows}`);
    addMerged(seen, ownProjectMergeRequests(rows));
    // Fewer than a full page of rows is the last page.
    if (rows.length < MERGED_PAGE_SIZE) return seen;
  }
}

/**
 * Get the subset of heads that have at least one merged merge request.
 * Results are cached per repository for 30 seconds.
 *
 * PAN-6908: every page is read once per process. Later loads learn new merges
 * from the newest merged page, which the boards read already, so they cost no
 * request of their own.
 *
 * PAN-3267: this used to run one `glab mr list --merged --source-branch <head>`
 * per head, so a polyrepo project cost one subprocess per (repo × head) —
 * mind-your-now spawned on the order of 240 glab processes per membership
 * refresh. That was slow enough to stall the dashboard's issue list, and
 * unreliable enough that something failed every cycle; a single failure aborts
 * the whole gather as `forge_unavailable`, so membership never refreshed. One
 * repo-wide list answers every head from the same data.
 *
 * @param repoPath - Path to the git repository (used as cwd for glab)
 * @param heads - Array of branch names to check for merged MRs
 * @param runner - Optional custom runner for testing
 * @param listRecent - The repo's newest merged MRs; the shared page by default
 * @returns Subset of heads with at least one merged MR
 */
export async function listGitLabMergedMergeRequestHeads(
  repoPath: string,
  heads: string[],
  runner: GitLabRunner = defaultGitLabRunner,
  listRecent: (repoPath: string) => Promise<readonly GlabMrRow[]> = listRecentMergedRepoMergeRequests,
): Promise<string[]> {
  if (!heads.length) return [];

  const cacheKey = repoPath.toLowerCase();
  const mergedSourceBranches = await cachedMergedSourceBranches(cacheKey, async () => {
    const seen = mergedSeen.get(cacheKey);
    if (seen) {
      const page = await listRecent(repoPath);
      // A full page with no known MR may have older unseen ones behind it.
      if (page.length < MERGED_PAGE_SIZE || page.some((row) => row.iid !== undefined && seen.iids.has(row.iid))) {
        addMerged(seen, page);
        return seen.branches;
      }
    }
    const all = await readAllMergedPages(repoPath, runner);
    mergedSeen.set(cacheKey, all);
    return all.branches;
  });

  return heads.filter((head) => mergedSourceBranches.has(head));
}
