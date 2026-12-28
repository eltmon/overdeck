/**
 * PAN-7790: no version is tagged before the desktop app was built from its files on macOS, Windows and Linux.
 *
 * CI on main builds it only on Linux, so the release of v0.102.0 failed after its tag was pushed. The workflow
 * `desktop-build` builds all three when it is started by hand, and publishes nothing.
 */
import { execFileSync } from 'node:child_process';

import { runGh } from '../github-quota/run-gh.js';

export const REPOSITORY = 'eltmon/overdeck';
const WORKFLOW = 'desktop-build.yml';
/** Not in the installer, and often changed on the day of a release. */
const NOT_BUILT = [':!.pan', ':!changelog.d', ':!changelog.mdx'];

export interface DesktopBuild {
  ok: boolean;
  /** The run is not finished, so a later look can say something else. */
  isRunning: boolean;
  detail: string;
}

export interface DesktopBuildDeps {
  /** The JSON of a read. */
  read: (path: string) => Promise<unknown>;
  startOnMain: () => Promise<void>;
  head: () => string;
  /** Whether HEAD has the same files as this commit, as far as they are built. False for a commit that is not here. */
  hasFilesOf: (sha: string) => boolean;
}

export interface Run { head_sha: string; status: string; conclusion: string | null; html_url: string }

/** The JSON of a read of GitHub. */
export const readGitHub = async (path: string): Promise<unknown> => JSON.parse((await runGh(['api', path], { caller: 'cli' })).stdout) as unknown;

/** Whether HEAD has the same files as this commit, apart from these pathspecs. False for a commit that is not here. */
export function headHasFilesOf(repoRoot: string, sha: string, except: string[]): boolean {
  try {
    execFileSync('git', ['diff', '--quiet', sha, 'HEAD', '--', '.', ...except], { cwd: repoRoot, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function depsFor(repoRoot: string): DesktopBuildDeps {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return {
    read: readGitHub,
    startOnMain: async () => { await runGh(['workflow', 'run', WORKFLOW, '--repo', REPOSITORY, '--ref', 'main'], { caller: 'cli' }); },
    head: () => git('rev-parse', 'HEAD'),
    hasFilesOf: (sha) => headHasFilesOf(repoRoot, sha, NOT_BUILT),
  };
}

/** Looks for the build of what is about to be released, and starts one when there is none. */
export async function checkDesktopBuild(repoRoot: string, deps: DesktopBuildDeps = depsFor(repoRoot)): Promise<DesktopBuild> {
  try {
    // Only runs that were started by hand: the one of a pull request builds a merge commit, not the commit that it names.
    const { workflow_runs: runs = [] } = await deps.read(`repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=30`) as { workflow_runs?: Run[] };
    const run = runs.find(({ head_sha }) => deps.hasFilesOf(head_sha));
    if (run) {
      if (run.status !== 'completed') return { ok: false, isRunning: true, detail: `still running, check again when it is done: ${run.html_url}` };
      if (run.conclusion === 'success') return { ok: true, isRunning: false, detail: `macOS, Windows and Linux built: ${run.html_url}` };
      return { ok: false, isRunning: false, detail: `${run.conclusion ?? 'no result'}: ${run.html_url}` };
    }
    const { sha } = await deps.read(`repos/${REPOSITORY}/commits/main`) as { sha: string };
    if (sha !== deps.head()) return { ok: false, isRunning: false, detail: 'not built yet, and HEAD is not the main of GitHub: push or pull main first' };
    await deps.startOnMain();
    return { ok: false, isRunning: true, detail: `started on main, takes about 30 minutes: https://github.com/${REPOSITORY}/actions/workflows/${WORKFLOW}` };
  } catch (error) {
    return { ok: false, isRunning: false, detail: `GitHub did not say: ${error instanceof Error ? error.message : String(error)}` };
  }
}
