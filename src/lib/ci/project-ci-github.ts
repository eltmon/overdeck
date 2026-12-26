import type { ProjectCiSuite } from '@overdeck/contracts';

import { isNoAnswer } from '../github-quota/no-answer.js';
import { runGh } from '../github-quota/run-gh.js';
import type { KeptAnswers } from '../kept-answers.js';

export type ProjectCiGhApi = (path: string) => Promise<unknown>;

/** PAN-4264: metered as caller ci-repair, skipped (GitHubQuotaPausedError) during a user REST pause. */
export const projectCiGhApi: ProjectCiGhApi = async (path) => {
  const { stdout } = await runGh(
    ['api', path, '-H', 'Accept: application/vnd.github+json'],
    { caller: 'ci-repair', timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
};

export async function resolveDefaultBranchHead(
  repo: string,
  branch: string,
  ghApi: ProjectCiGhApi = projectCiGhApi,
): Promise<string | null> {
  const response = await ghApi(
    `repos/${repo}/branches/${encodeURIComponent(branch)}`,
  ) as { commit?: { sha?: string } };
  return response.commit?.sha ?? null;
}

/** PAN-4618: the workflow whose newest push run marks the commit CI describes. */
export const MAIN_CI_WORKFLOW_FILE = 'ci.yml';

type SuiteResult = Pick<ProjectCiSuite, 'status' | 'conclusion'>;

export const isFinishedSuite = (suite: SuiteResult): boolean => suite.status === 'completed';
export const isFailedSuite = (suite: SuiteResult): boolean => isFinishedSuite(suite) && !['success', 'skipped', 'neutral'].includes(suite.conclusion ?? '');

/** GitHub answered "not found". A refusal, a pause or a lost connection is not that. */
export function isNotFoundAnswer(error: unknown): boolean {
  // runGh rethrows the execFile error: the gh text `gh: Not Found (HTTP 404)` is on `stderr` and in `message`.
  const failure = error as { message?: unknown; stderr?: unknown } | null | undefined;
  return !isNoAnswer(error) && /HTTP 404/.test(`${String(failure?.stderr ?? '')} ${String(failure?.message ?? error)}`);
}

/** PAN-7437: the commit of the default branch at which GitHub said that there is no `ci.yml`. */
let missingWorkflows: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
const missingKey = (repo: string): string => `no-workflow:${repo.toLowerCase()}`;

/** Only the primary dashboard calls this. Without a store nothing is remembered. */
export function keepMissingWorkflows(store: typeof missingWorkflows): void {
  missingWorkflows = store;
}

export function noteCiWorkflowMissing(repo: string, sha: string): void {
  missingWorkflows?.set(missingKey(repo), sha, true);
}

export function ciWorkflowMissingAt(repo: string, sha: string): boolean {
  return missingWorkflows?.get(missingKey(repo), sha) != null;
}

/**
 * PAN-4618: the newest default-branch commit CI was started for — the head_sha
 * of the newest push run of the CI workflow. Bookkeeping pushes start no CI
 * run, so this is usually older than the branch head. Falls back to the branch
 * head when the project has no such workflow (404) or no push run of it yet.
 *
 * With `branchHead`, the commit the local GitHub state names, a missing workflow
 * is asked about once per commit. The branch is still read, because the local
 * state does not say which branch it answered for.
 */
export async function resolveCiHead(
  repo: string,
  branch: string,
  ghApi: ProjectCiGhApi = projectCiGhApi,
  branchHead?: string,
): Promise<string | null> {
  let response: { workflow_runs?: Array<{ head_sha?: string }> } = {};
  if (branchHead === undefined || !ciWorkflowMissingAt(repo, branchHead)) {
    try {
      response = await ghApi(
        `repos/${repo}/actions/workflows/${MAIN_CI_WORKFLOW_FILE}/runs?branch=${encodeURIComponent(branch)}&event=push&per_page=1`,
      ) as typeof response;
    } catch (error) {
      if (!isNotFoundAnswer(error)) throw error;
      if (branchHead !== undefined) noteCiWorkflowMissing(repo, branchHead);
    }
  }
  return response.workflow_runs?.[0]?.head_sha ?? resolveDefaultBranchHead(repo, branch, ghApi);
}
