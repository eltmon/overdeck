/**
 * PAN-6339: the checks state of a PR head, confirmed with the head's workflow
 * runs. GitHub is read only when the rows alone would pass, so a failing or
 * running head costs nothing.
 */
import { checksState, isCiWorkflow, type CheckRow, type ChecksState, type HeadRuns } from './checks-rule.js';

/** `gh api <path>` on the PR's host, parsed. */
export type HeadChecksGhApi = (path: string) => Promise<unknown>;

export interface PrHead {
  repository: string;
  sha: string | null | undefined;
  mergeable: boolean | null;
}

/** True when the rows would pass if nothing else were expected: the only case worth a read. */
export function rowsWouldPass(rows: readonly CheckRow[]): boolean {
  return checksState(rows, { runs: [], expects: 'none', mergeable: true, nowMs: 0 }) === 'green';
}

async function readHeadRuns(repository: string, sha: string, ghApi: HeadChecksGhApi): Promise<Pick<HeadRuns, 'runs' | 'expects'>> {
  const { workflow_runs: found = [] } = (await ghApi(`repos/${repository}/actions/runs?head_sha=${sha}&per_page=100`)) as {
    workflow_runs?: Array<{ id: number; path: string; status: string; conclusion: string | null }>;
  };
  const runs = found.map(({ id, path, status, conclusion }) => ({ id, workflow: path, status, conclusion }));
  if (runs.some((run) => isCiWorkflow(run.workflow))) return { runs, expects: 'ci' };
  // The CI run is missing: not created yet, or this repository has none to wait for.
  const { workflows = [] } = (await ghApi(`repos/${repository}/actions/workflows?per_page=100`)) as {
    workflows?: Array<{ path: string; state: string }>;
  };
  const active = workflows.filter((workflow) => workflow.state === 'active' && workflow.path.startsWith('.github/workflows/'));
  return { runs, expects: active.some((workflow) => isCiWorkflow(workflow.path)) ? 'ci' : active.length > 0 ? 'any' : 'none' };
}

/** Rejects when GitHub could not be read; the caller must not call that green. */
export async function confirmedChecksState(
  rows: readonly CheckRow[],
  head: PrHead,
  ghApi: HeadChecksGhApi,
  nowMs: number = Date.now(),
): Promise<ChecksState> {
  if (!rowsWouldPass(rows)) return checksState(rows);
  if (!head.sha) return 'pending';
  const read = await readHeadRuns(head.repository, head.sha, ghApi);
  return checksState(rows, { ...read, mergeable: head.mergeable === true, nowMs });
}
