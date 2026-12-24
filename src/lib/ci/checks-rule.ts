/**
 * PAN-6339: the one rule for when checks passed, failed or are not decided yet.
 * PR watch notices, `pan pr wait` / `wait_pull_request` and `pan ci wait` /
 * `wait_ci` all judge with it, so they cannot disagree. Pure.
 *
 * Two facts about GitHub shape it:
 *
 * - The check rows of a commit hold only the jobs created so far. Right after a
 *   push that is an app's skipped check, and a job with `needs` appears only
 *   when the jobs it needs end. So rows can say red or pending, but green also
 *   needs the commit's workflow runs to have finished.
 * - A cancelled run is no verdict, and it leaves its `if: always()` aggregate
 *   jobs (`test`, `lint`) as FAILURE, not CANCELLED.
 */
import { MAIN_CI_WORKFLOW_FILE } from './project-ci-github.js';

export type ChecksState = 'green' | 'red' | 'pending';

/** A `statusCheckRollup` row: a check run (`name`, `status`, `conclusion`) or a commit status (`context`, `state`). */
export interface CheckRow {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  startedAt?: string | null;
}

/** One workflow run of a commit. A run id or a check suite id: both grow with time. */
export interface HeadRun {
  id: number;
  /** The workflow file; runs of one workflow supersede each other. */
  workflow: string;
  status: string;
  conclusion: string | null;
}

/** What GitHub says about the commit's workflow runs. */
export interface HeadRuns {
  runs: readonly HeadRun[];
  /** The run to wait for: the CI workflow's, any workflow's, or none (the repository has no workflows). */
  expects: 'ci' | 'any' | 'none';
  /** Whether the PR merges cleanly. GitHub starts no `pull_request` run for a conflicting PR. */
  mergeable: boolean;
  nowMs: number;
}

/**
 * A commit whose CI has not started after this long never gets one: the
 * workflow's branch or path filter excluded it, or a newer commit took its place.
 */
export const CI_NEVER_STARTED_MS = 10 * 60_000;

const PASSING = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
/** The run stopped before it judged the code, and a newer run is expected to. */
const NO_VERDICT = new Set(['CANCELLED', 'STALE']);

const upper = (value: string | null | undefined): string => (value ?? '').toUpperCase();

/** GitHub may append the ref to a run's path: `.github/workflows/ci.yml@main`. */
export function isCiWorkflow(path: string): boolean {
  return path.split('@')[0]!.endsWith(`/${MAIN_CI_WORKFLOW_FILE}`);
}

/**
 * Review of #3993: conclusions that are a verdict on the code. CANCELLED,
 * TIMED_OUT, STARTUP_FAILURE, STALE and ACTION_REQUIRED say the runner or the
 * workflow did not finish, not that a check failed.
 */
export const COUNTED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'ERROR']);

/**
 * PAN-6178: an aggregate check (`test`, which needs `test-shard (N/4)` and
 * `test-e2e`) concludes FAILURE when the jobs it needs were cancelled, as a
 * cancelled or re-run workflow run does. That failure is no verdict on the code
 * when every same-prefix check that failed with it (`test-…`, `test (…)`,
 * `test / …`) ended without one. A child may be an aggregate itself (PAN-7199:
 * `test` needs `test-e2e`, which needs `test-e2e-shard (N/4)`).
 */
export function failsOnlyOnUncountedChildren<T extends { name: string; conclusion: string }>(check: T, failures: readonly T[]): boolean {
  const prefixes = [`${check.name}-`, `${check.name} (`, `${check.name} / `];
  const children = failures.filter((other) => other !== check && prefixes.some((prefix) => other.name.startsWith(prefix)));
  return children.length > 0 && children.every((child) => !COUNTED_CHECK_CONCLUSIONS.has(child.conclusion.toUpperCase())
    || failsOnlyOnUncountedChildren(child, failures));
}

/** GitHub's and Go's zero times are not a start. */
function startedMs(row: CheckRow): number | null {
  const ms = Date.parse(row.startedAt ?? '');
  return Number.isFinite(ms) && ms > Date.UTC(1971, 0, 1) ? ms : null;
}

/** True when a later run of the same check passed. */
function passedLater(row: CheckRow, rows: readonly CheckRow[]): boolean {
  const started = startedMs(row);
  return started !== null && rows.some((other) => other.name === row.name
    && PASSING.has(upper(other.conclusion)) && (startedMs(other) ?? 0) > started);
}

/**
 * The state of a commit's checks. Without `head` the answer rests on the rows
 * alone, so `green` means only "nothing present is failing or running": enough
 * for a board or a candidate list that another gate judges again, never for
 * telling an agent that checks passed.
 */
export function checksState(rows: readonly CheckRow[], head?: HeadRuns): ChecksState {
  if (rows.length === 0) return 'pending';

  const failures = rows.flatMap((row) => {
    const conclusion = upper(row.conclusion);
    const state = upper(row.state);
    const verdict = conclusion && !PASSING.has(conclusion) ? conclusion : state === 'FAILURE' || state === 'ERROR' ? state : null;
    return verdict ? [{ name: row.name ?? row.context ?? '', conclusion: verdict, row }] : [];
  });
  if (failures.some((failure) => !NO_VERDICT.has(failure.conclusion) && !failsOnlyOnUncountedChildren(failure, failures))) return 'red';
  if (rows.some((row) => (row.status && upper(row.status) !== 'COMPLETED') || ['PENDING', 'EXPECTED'].includes(upper(row.state)))) return 'pending';
  // What is left in `failures` is no verdict: pending, unless a later run of the same check gave one.
  if (failures.some(({ row }) => !head || !passedLater(row, rows))) return 'pending';
  if (!head) return 'green';

  if (head.runs.length > 0) {
    const runs = workflowRunsState(head.runs);
    if (runs !== 'green') return runs === 'red' ? 'red' : 'pending';
  }
  const started = head.expects === 'none' || head.runs.some((run) => head.expects === 'any' || isCiWorkflow(run.workflow));
  if (started) return 'green';
  const firstCheck = Math.min(...rows.map((row) => startedMs(row) ?? Infinity));
  return head.mergeable && head.nowMs - firstCheck >= CI_NEVER_STARTED_MS ? 'green' : 'pending';
}

/**
 * The state of a commit's workflow runs. `cancelled` when a workflow's newest
 * run was cancelled: the commit has no verdict, and only a newer commit or a
 * re-run gives one.
 */
export function workflowRunsState(runs: readonly HeadRun[]): ChecksState | 'cancelled' {
  if (runs.length === 0) return 'pending';
  let cancelled = false;
  let pending = false;
  for (const run of runs) {
    const conclusion = run.status === 'completed' ? upper(run.conclusion) : '';
    if (conclusion === '') pending = true;
    else if (NO_VERDICT.has(conclusion)) cancelled ||= !runs.some((other) => other.workflow === run.workflow && other.id > run.id);
    else if (!PASSING.has(conclusion)) return 'red';
  }
  return cancelled ? 'cancelled' : pending ? 'pending' : 'green';
}
