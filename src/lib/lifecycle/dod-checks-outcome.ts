/** DoD row 2's reading of a PR's checks. Extracted from dod-gate.ts (PAN-6837) to keep it under the file-size ceiling. */
import { isAdvisoryCheckName } from '../advisory-checks.js';
import type { IssuePullRequestData } from '../overdeck/pull-requests.js';

/** The PR's check-run rollup, collapsed to the one question row 2 asks. An advisory check never decides it: CodeRabbit cancels its own after a merge (PAN-7425). */
export function checksOutcome(pr: IssuePullRequestData): { state: 'green' | 'red' | 'pending' | 'none'; detail: string } {
  const verdict = (run: { conclusion?: string | null; status?: string | null; state?: string | null }) =>
    (run.conclusion ?? run.state ?? run.status ?? '').toUpperCase();
  const passed = (run: Parameters<typeof verdict>[0]) => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(verdict(run));
  const runs = (pr.statusCheckRollup ?? []).filter((run) => passed(run) || !isAdvisoryCheckName(run.name ?? run.context));
  if (runs.length === 0) return { state: 'none', detail: 'no checks reported on the pull request' };
  const failed = runs.filter(run => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(verdict(run)));
  if (failed.length > 0) return { state: 'red', detail: `${failed.length} of ${runs.length} check(s) not green` };
  const pending = runs.filter(run => !passed(run));
  if (pending.length > 0) return { state: 'pending', detail: `${pending.length} of ${runs.length} check(s) still running` };
  return { state: 'green', detail: `all ${runs.length} check(s) green` };
}
