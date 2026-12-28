/**
 * PAN-7810: the proof that the tests pass is the green CI run of main, and not a run of the suite on this computer.
 *
 * It only reads. A run is never started from here.
 */
import { headHasFilesOf, readGitHub, REPOSITORY, type Run } from './desktop-build-check.js';

/** `ci.yml` does not run for a push of only the first two, and release notes are repaired at the last minute. */
const NOT_TESTED = [':!.pan', ':!.overdeck/memory', ':!changelog.d', ':!changelog.mdx'];

export interface CiRun {
  ok: boolean;
  /** The run is not finished, so a later look can say something else. */
  isRunning: boolean;
  detail: string;
}

/** Looks for the CI run of main for what is about to be released: the newest finished one with the same files decides. */
export async function checkCiRun(repoRoot: string): Promise<CiRun> {
  try {
    const { workflow_runs: runs = [] } = await readGitHub(`repos/${REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=50`) as { workflow_runs?: Run[] };
    let running: Run | undefined;
    for (const run of runs) {
      // A newer push replaces a waiting run: `cancelled` says nothing about the files.
      if (run.conclusion === 'cancelled' || !headHasFilesOf(repoRoot, run.head_sha, NOT_TESTED)) continue;
      if (run.status !== 'completed') {
        running ??= run;
        continue;
      }
      if (run.conclusion === 'success') return { ok: true, isRunning: false, detail: `green on main: ${run.html_url}` };
      return { ok: false, isRunning: false, detail: `${run.conclusion ?? 'no result'} on main: ${run.html_url}` };
    }
    if (running) return { ok: false, isRunning: true, detail: `still running on main, check again when it is done: ${running.html_url}` };
    return { ok: false, isRunning: false, detail: 'CI has not run on main for these files: push main and wait for CI' };
  } catch (error) {
    return { ok: false, isRunning: false, detail: `GitHub did not say: ${error instanceof Error ? error.message : String(error)}` };
  }
}
