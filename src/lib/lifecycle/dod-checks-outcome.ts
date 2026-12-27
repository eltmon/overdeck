/**
 * DoD row 2's reading of a PR's checks. Extracted from dod-gate.ts (PAN-6837) to keep it under the file-size ceiling.
 *
 * PAN-7597: where the tests run on CI, the test job alone decides, by the merge
 * rule's own two questions about it. Elsewhere nobody knows which check runs the
 * tests, so all of them count. A check that is not green and does not decide is
 * named, so that it is not lost.
 */
import { isAdvisoryCheckName } from '../advisory-checks.js';
import { summarizeTestChecks, testJobSucceeded } from '../cloister/pr-facts.js';
import { isCiTestRollupCheck } from '../cloister/verification-tests-mode.js';
import type { IssuePullRequestData } from '../overdeck/pull-requests.js';

type CheckRow = IssuePullRequestData['statusCheckRollup'][number];

export interface ChecksOutcome {
  state: 'green' | 'red' | 'pending' | 'none';
  detail: string;
}

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED']);

const verdictOf = (run: CheckRow): string => (run.conclusion || run.state || run.status || '').toUpperCase();
const passed = (run: CheckRow): boolean => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(verdictOf(run));
const finished = (run: CheckRow): boolean => passed(run) || (run.status ? run.status.toUpperCase() === 'COMPLETED' : FAILED.has(verdictOf(run)));
const nameOf = (run: CheckRow): string => run.name ?? run.context ?? 'unnamed check';

/** GitHub's zero time is no time. */
function timeOf(value: string | null | undefined): number | null {
  const ms = Date.parse(value ?? '');
  return Number.isFinite(ms) && ms > Date.UTC(1971, 0, 1) ? ms : null;
}

function endedAfterMerge(run: CheckRow, pr: IssuePullRequestData): boolean {
  const [ended, merged] = [timeOf(run.completedAt), timeOf(pr.mergedAt)];
  return ended !== null && merged !== null && ended > merged;
}

/** `wsl cancelled after 35 min (ended after the merge)` */
function describeCheck(run: CheckRow, pr: IssuePullRequestData): string {
  const name = nameOf(run);
  if (!finished(run)) return `${name} still running`;
  const [started, ended] = [timeOf(run.startedAt), timeOf(run.completedAt)];
  const minutes = started !== null && ended !== null ? Math.round((ended - started) / 60_000) : 0;
  return `${name} ${verdictOf(run).toLowerCase().replaceAll('_', ' ')}${minutes > 0 ? ` after ${minutes} min` : ''}${endedAfterMerge(run, pr) ? ' (ended after the merge)' : ''}`;
}

const named = (runs: readonly CheckRow[], pr: IssuePullRequestData): string => runs.map((run) => describeCheck(run, pr)).join(', ');

/** The test job of a project whose tests run on CI (`verification.tests: ci`). */
function testJobOutcome(pr: IssuePullRequestData): ChecksOutcome {
  const runs = pr.statusCheckRollup ?? [];
  const others = runs.filter((run) => !isCiTestRollupCheck(run) && !passed(run));
  const beside = others.length > 0 ? `; not part of the tests: ${named(others, pr)}` : '';
  const tests = runs.filter((run) => isCiTestRollupCheck(run) && !passed(run));
  switch (summarizeTestChecks(runs)) {
    case 'red': return { state: 'red', detail: `test job not green: ${named(tests.filter(finished), pr)}${beside}` };
    case 'pending': return { state: 'pending', detail: `test job not finished: ${named(tests, pr)}${beside}` };
    case 'none': return { state: 'none', detail: `no test job reported on the pull request${beside}` };
    case 'green': {
      if (!testJobSucceeded(runs)) return { state: 'none', detail: `the test job was skipped${beside}` };
      // The merge gate lets a skipped part through when another part passed; so does this row, and names it.
      const skipped = runs.filter((run) => isCiTestRollupCheck(run) && verdictOf(run) === 'SKIPPED');
      return { state: 'green', detail: `test job passed${skipped.length > 0 ? ` (skipped: ${skipped.map(nameOf).join(', ')})` : ''}${beside}` };
    }
  }
}

/**
 * Every check of the PR, collapsed to the one question row 2 asks. An advisory
 * check never decides it: CodeRabbit cancels its own after a merge (PAN-7425).
 * Any other one may be the tests, so it counts whenever and however it ended.
 */
function allChecksOutcome(pr: IssuePullRequestData): ChecksOutcome {
  const all = pr.statusCheckRollup ?? [];
  const runs = all.filter((run) => passed(run) || !isAdvisoryCheckName(nameOf(run)));
  const advisory = all.filter((run) => !runs.includes(run));
  const beside = advisory.length > 0 ? `; not counted: ${named(advisory, pr)}` : '';
  if (runs.length === 0) return { state: 'none', detail: `no checks reported on the pull request${beside}` };
  const failed = runs.filter((run) => FAILED.has(verdictOf(run)));
  if (failed.length > 0) return { state: 'red', detail: `${failed.length} of ${runs.length} check(s) not green: ${named(failed, pr)}${beside}` };
  const pending = runs.filter((run) => !passed(run));
  if (pending.length > 0) return { state: 'pending', detail: `${pending.length} of ${runs.length} check(s) not finished: ${named(pending, pr)}${beside}` };
  return { state: 'green', detail: `all ${runs.length} check(s) green${beside}` };
}

export function checksOutcome(pr: IssuePullRequestData, testsOnCi = false): ChecksOutcome {
  return testsOnCi ? testJobOutcome(pr) : allChecksOutcome(pr);
}
