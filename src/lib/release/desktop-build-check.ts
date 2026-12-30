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
/**
 * What a release check ignores: a change of only these needs no new CI run and no new desktop build. Neither reads them
 * from the installer or the tests, and they often change on the day of a release (`ci.yml` does not even run for a push
 * of only `.pan` or memory notes). Both checks use this list through `changedSince`.
 */
export const NEEDS_NO_NEW_RUN = [':!.pan', ':!.overdeck/memory', ':!changelog.d', ':!changelog.mdx'];
/** How many changed files are named before a new build starts. */
const NAMED_FILES = 20;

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
  /** As `changedSince`, in the checkout that is released. */
  changedSince: (sha: string) => string[] | null;
  /** Prints for the person who runs the command. */
  say: (text: string) => void;
}

export interface Run { head_sha: string; status: string; conclusion: string | null; html_url: string }

/** The JSON of a read of GitHub. */
export const readGitHub = async (path: string): Promise<unknown> => JSON.parse((await runGh(['api', path], { caller: 'cli' })).stdout) as unknown;

/** What differs between this commit and HEAD, apart from NEEDS_NO_NEW_RUN. null for a commit that is not here. */
export function changedSince(repoRoot: string, sha: string): string[] | null {
  try {
    const names = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', sha, 'HEAD', '--', '.', ...NEEDS_NO_NEW_RUN], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      // At the default of 1 MB, a long list would look like a commit that is not here.
      maxBuffer: 64 * 1024 * 1024,
    });
    return names.split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

/** Why a new build starts: what changed since the newest green one that this checkout knows. */
function reasonForNewBuild(runs: Run[], deps: DesktopBuildDeps): string {
  for (const { head_sha, conclusion, html_url } of runs) {
    if (conclusion !== 'success') continue;
    const files = deps.changedSince(head_sha);
    if (!files) continue;
    const lines = files.slice(0, NAMED_FILES).map((file) => `  ${file}`);
    if (files.length > NAMED_FILES) lines.push(`  and ${files.length - NAMED_FILES} more: git diff --name-only ${head_sha} HEAD`);
    const count = files.length === 1 ? '1 file' : `${files.length} files`;
    return [`Desktop builds: ${count} changed since the last green build (${html_url}), so a new one starts:`, ...lines].join('\n');
  }
  return 'Desktop builds: no green build of a commit in this checkout, so a new one starts.';
}

function depsFor(repoRoot: string): DesktopBuildDeps {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return {
    read: readGitHub,
    startOnMain: async () => { await runGh(['workflow', 'run', WORKFLOW, '--repo', REPOSITORY, '--ref', 'main'], { caller: 'cli' }); },
    head: () => git('rev-parse', 'HEAD'),
    changedSince: (sha) => changedSince(repoRoot, sha),
    say: (text) => console.log(text),
  };
}

/** Looks for the build of what is about to be released, and starts one when there is none. */
export async function checkDesktopBuild(repoRoot: string, deps: DesktopBuildDeps = depsFor(repoRoot)): Promise<DesktopBuild> {
  try {
    // Only runs that were started by hand: the one of a pull request builds a merge commit, not the commit that it names.
    const { workflow_runs: runs = [] } = await deps.read(`repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=30`) as { workflow_runs?: Run[] };
    const run = runs.find(({ head_sha }) => deps.changedSince(head_sha)?.length === 0);
    if (run) {
      if (run.status !== 'completed') return { ok: false, isRunning: true, detail: `still running, check again when it is done: ${run.html_url}` };
      if (run.conclusion === 'success') return { ok: true, isRunning: false, detail: `macOS, Windows and Linux built: ${run.html_url}` };
      return { ok: false, isRunning: false, detail: `${run.conclusion ?? 'no result'}: ${run.html_url}` };
    }
    const { sha } = await deps.read(`repos/${REPOSITORY}/commits/main`) as { sha: string };
    if (sha !== deps.head()) return { ok: false, isRunning: false, detail: 'not built yet, and HEAD is not the main of GitHub: push or pull main first' };
    deps.say(reasonForNewBuild(runs, deps));
    await deps.startOnMain();
    return { ok: false, isRunning: true, detail: `started on main, takes about 30 minutes: https://github.com/${REPOSITORY}/actions/workflows/${WORKFLOW}` };
  } catch (error) {
    return { ok: false, isRunning: false, detail: `GitHub did not say: ${error instanceof Error ? error.message : String(error)}` };
  }
}
