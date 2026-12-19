import { runGh } from '../github-quota/run-gh.js';

/** FR-1: whether a GitHub repo has CI, read live from the forge; never a stored flag. */
export type RepoCiPresence = 'present' | 'absent' | 'unknown';

export type CiPresenceGhApi = (path: string) => Promise<unknown>;

const GH_TIMEOUT_MS = 10_000;
const WORKFLOWS_PER_PAGE = 100;

export const ciPresenceGhApi: CiPresenceGhApi = async (path) => {
  const { stdout } = await runGh(
    ['api', path, '-H', 'Accept: application/vnd.github+json'],
    { caller: 'other', timeout: GH_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
};

interface WorkflowsResponse {
  workflows?: Array<{ path?: string; state?: string }>;
}

interface TotalCountResponse {
  total_count?: number;
}

/** runGh rethrows the execFile error: gh's `HTTP <code>` text is on `stderr` and in `message`. */
function matchesHttpStatus(error: unknown, pattern: RegExp): boolean {
  const failure = error as { message?: unknown; stderr?: unknown };
  return pattern.test(`${String(failure?.stderr ?? '')} ${String(failure?.message ?? error)}`);
}

/** FR-3: a commit-endpoint 404/409/422 means an empty repo or missing ref — counts as zero, not unknown. */
async function countOrUnknown(ghApi: CiPresenceGhApi, path: string): Promise<number | 'unknown'> {
  try {
    const response = await ghApi(path) as TotalCountResponse;
    return response.total_count ?? 0;
  } catch (error) {
    if (matchesHttpStatus(error, /HTTP (404|409|422)/)) return 0;
    return 'unknown';
  }
}

/** FR-1..FR-3: whether a GitHub repo has CI, read from the forge. */
export async function detectGitHubRepoCi(
  slug: string,
  ghApi: CiPresenceGhApi = ciPresenceGhApi,
): Promise<RepoCiPresence> {
  try {
    // PAN-6757: every page counts; an active workflow may follow 100 disabled ones.
    for (let page = 1; ; page += 1) {
      const response = await ghApi(
        `repos/${slug}/actions/workflows?per_page=${WORKFLOWS_PER_PAGE}&page=${page}`,
      ) as WorkflowsResponse;
      const workflows = response.workflows ?? [];
      const hasActive = workflows.some(
        (workflow) => workflow.path?.startsWith('.github/workflows/') && workflow.state === 'active',
      );
      if (hasActive) return 'present';
      if (workflows.length < WORKFLOWS_PER_PAGE) break;
    }
  } catch {
    return 'unknown';
  }

  const checkRuns = await countOrUnknown(ghApi, `repos/${slug}/commits/HEAD/check-runs?per_page=1`);
  if (checkRuns === 'unknown') return 'unknown';
  const statuses = await countOrUnknown(ghApi, `repos/${slug}/commits/HEAD/status`);
  if (statuses === 'unknown') return 'unknown';

  return checkRuns + statuses > 0 ? 'present' : 'absent';
}
