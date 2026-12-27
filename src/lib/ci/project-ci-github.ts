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

/**
 * PAN-7437: where GitHub said that there is no `ci.yml`. The mark is what `workflowsMark` gives, so the
 * answer stands until the workflows of the default branch change (PAN-7477).
 */
let missingWorkflows: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
const missingKey = (repo: string): string => `no-workflow:${repo.toLowerCase()}`;

/** Only the primary dashboard calls this. Without a store nothing is remembered. */
export function keepMissingWorkflows(store: typeof missingWorkflows): void {
  missingWorkflows = store;
}

/** The id of the workflows folder, or the commit while that id is not known. */
export function workflowsMark({ sha, workflows }: { sha: string; workflows?: string | null }): string {
  return workflows === undefined ? sha : `workflows ${workflows ?? 'none'}`;
}

export function noteCiWorkflowMissing(repo: string, mark: string): void {
  missingWorkflows?.set(missingKey(repo), mark, true);
}

export function ciWorkflowMissingAt(repo: string, mark: string): boolean {
  return missingWorkflows?.get(missingKey(repo), mark) != null;
}
