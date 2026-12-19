/** DoD row 2's reading of a PR's checks. Extracted from dod-gate.ts (PAN-6837) to keep it under the file-size ceiling. */
import type { IssuePullRequestData } from '../overdeck/pull-requests.js';

/** The PR's check-run rollup, collapsed to the one question row 2 asks. */
export function checksOutcome(pr: IssuePullRequestData): { state: 'green' | 'red' | 'pending' | 'none'; detail: string } {
  const runs = pr.statusCheckRollup ?? [];
  if (runs.length === 0) return { state: 'none', detail: 'no checks reported on the pull request' };
  const verdict = (run: { conclusion?: string | null; status?: string | null; state?: string | null }) =>
    (run.conclusion ?? run.state ?? run.status ?? '').toUpperCase();
  const failed = runs.filter(run => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(verdict(run)));
  if (failed.length > 0) return { state: 'red', detail: `${failed.length} of ${runs.length} check(s) not green` };
  const pending = runs.filter(run => !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(verdict(run)));
  if (pending.length > 0) return { state: 'pending', detail: `${pending.length} of ${runs.length} check(s) still running` };
  return { state: 'green', detail: `all ${runs.length} check(s) green` };
}
