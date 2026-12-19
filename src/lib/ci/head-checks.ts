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
  number: number;
  sha: string | null | undefined;
  mergeable: boolean | null;
}

/** True when the rows would pass if nothing else were expected: the only case worth a read. */
export function rowsWouldPass(rows: readonly CheckRow[]): boolean {
  return checksState(rows, { runs: [], expects: 'none', mergeable: true, nowMs: 0 }) === 'green';
}

const PAGE_SIZE = 100;

/** Every page of an Actions list. A page that cannot be read fails the whole read: a run left out could be the one still going. */
async function readAll<T>(path: string, list: string, ghApi: HeadChecksGhApi): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; ; page += 1) {
    const answer = (await ghApi(`${path}per_page=${PAGE_SIZE}${page > 1 ? `&page=${page}` : ''}`)) as Record<string, T[] | undefined>;
    const found = answer[list] ?? [];
    items.push(...found);
    if (found.length < PAGE_SIZE) return items;
  }
}

async function readHeadRuns(repository: string, sha: string, ghApi: HeadChecksGhApi): Promise<Pick<HeadRuns, 'runs' | 'expects'>> {
  const found = await readAll<{ id: number; path: string; status: string; conclusion: string | null }>(
    `repos/${repository}/actions/runs?head_sha=${sha}&`, 'workflow_runs', ghApi,
  );
  const runs = found.map(({ id, path, status, conclusion }) => ({ id, workflow: path, status, conclusion }));
  if (runs.some((run) => isCiWorkflow(run.workflow))) return { runs, expects: 'ci' };
  // The CI run is missing: not created yet, or this repository has none to wait for.
  const workflows = await readAll<{ path: string; state: string }>(`repos/${repository}/actions/workflows?`, 'workflows', ghApi);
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
  const state = checksState(rows, { ...read, mergeable: head.mergeable === true, nowMs });
  if (state !== 'green') return state;
  // PAN-6867: after a push during the reads above, this green is the old head's. The webhook that
  // reports the push can arrive seconds later, so GitHub is asked for the PR's head itself.
  const pull = (await ghApi(`repos/${head.repository}/pulls/${head.number}`)) as { head?: { sha?: string } };
  return pull.head?.sha === head.sha ? 'green' : 'pending';
}
