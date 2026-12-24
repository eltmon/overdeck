/**
 * PAN-7238: did `main` move under a pull request since its checks ran?
 *
 * GitHub runs `pull_request` checks on the merge of the head with `main` at
 * the moment the run is created. Two pull requests can each be green on an
 * older `main` and red together (#7257 and #7242). So before the merge door
 * lands a pull request as it is, it asks what `main` gained since that moment.
 * The checks are stale when that change and the pull request share a code
 * file, or both touch an area whose tests cover it as a whole.
 *
 * A re-run keeps the run's creation time and its old merge commit, so only a
 * new head gets checks on the current `main`: the door brings the branch up to
 * date. That costs one CI run, so unrelated changes never count as stale.
 */
import { githubApi, githubApiAllPages } from '../github-app.js';
import { withDefaultGitHubCaller } from '../github-quota/caller-context.js';

/** Areas where a change to one file can break the tests of another. */
const SHARED_CHECK_AREAS = ['src/dashboard/frontend/src/'] as const;

/** GitHub lists at most this many files of a comparison. */
const COMPARE_FILE_LIMIT = 300;

/** Prose, plan state and the union-merged test list break no other change's checks. */
function countsForChecks(file: string): boolean {
  return !file.startsWith('.pan/') && !/\.mdx?$/.test(file) && file !== 'scripts/frontend-test-subset.txt';
}

/** The code file, or else the area, that both changes touch; null when they touch none. */
export function checkOverlap(a: readonly string[], b: readonly string[]): string | null {
  const other = new Set(b.filter(countsForChecks));
  const mine = a.filter(countsForChecks);
  return mine.find((file) => other.has(file))
    ?? SHARED_CHECK_AREAS.find((area) => mine.some((file) => file.startsWith(area)) && [...other].some((file) => file.startsWith(area)))
    ?? null;
}

export interface StaleChecksInput {
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  targetBranch: string;
}

export interface StaleChecks {
  /** What `main` and the pull request both changed; null when the checks still hold. */
  overlap: string | null;
  /** The pull request's files; empty when the answer needed no file read. */
  files: string[];
}

export interface StaleChecksDeps {
  get?: typeof githubApi;
  getAll?: typeof githubApiAllPages;
}

/** Reads the forge only. Throws when a read fails: an unknown answer is not "fresh". */
export async function readStaleChecks(input: StaleChecksInput, deps: StaleChecksDeps = {}): Promise<StaleChecks> {
  const get = deps.get ?? githubApi;
  const getAll = deps.getAll ?? githubApiAllPages;
  const { headSha, targetBranch } = input;
  const repo = `/repos/${input.owner}/${input.repo}`;
  const target = encodeURIComponent(targetBranch);
  return withDefaultGitHubCaller('merge', async () => {
    const behind = await get<{ total_commits?: number }>(`${repo}/compare/${headSha}...${target}?per_page=1`);
    if (behind.total_commits === 0) return { overlap: null, files: [] };

    const { workflow_runs: runs = [] } = await get<{ workflow_runs?: Array<{ workflow_id: number; created_at: string }> }>(
      `${repo}/actions/runs?head_sha=${headSha}&event=pull_request&per_page=100`,
    );
    const newest = new Map<number, string>();
    for (const run of runs) if (run.created_at > (newest.get(run.workflow_id) ?? '')) newest.set(run.workflow_id, run.created_at);
    const ranAt = [...newest.values()].sort()[0];
    if (!ranAt) return { overlap: null, files: [] };

    const [tested] = await get<Array<{ sha: string }>>(`${repo}/commits?sha=${target}&until=${encodeURIComponent(ranAt)}&per_page=1`);
    if (!tested) return { overlap: null, files: [] };
    const [moved, changed] = await Promise.all([
      get<{ files?: Array<{ filename: string }> }>(`${repo}/compare/${tested.sha}...${target}`),
      getAll<{ filename: string }>(`${repo}/pulls/${input.number}/files`),
    ]);
    const files = changed.map((file) => file.filename);
    const movedFiles = (moved.files ?? []).map((file) => file.filename);
    const overlap = checkOverlap(files, movedFiles)
      ?? (movedFiles.length >= COMPARE_FILE_LIMIT ? 'more files than GitHub lists' : null);
    return { overlap, files };
  });
}
