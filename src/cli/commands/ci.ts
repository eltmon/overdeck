/**
 * `pan ci wait [branch] [--commit <sha>]` (PAN-6698 WI-8): block until CI
 * finishes on a commit, without polling GitHub. Exit codes: `WAIT_EXIT` in
 * `github-wait-loop.ts`; 5 means a newer commit superseded this one.
 */
import type { Command } from 'commander';

import { ciWaitOutcome } from '../../dashboard/server/services/github-wait/predicates.js';
import {
  DEFAULT_WAIT_TIMEOUT, defaultGitHubWaitCliDeps, exitWith, originRepository, parseWaitTimeout, runWaitLoop, WaitUsageError,
  type GitHubWaitCliDeps,
} from './github-wait-loop.js';

interface CiAnswer {
  sha: string | null;
  suites: ReadonlyArray<{ name: string; status: string; conclusion: string | null; isCi: boolean }>;
}

export interface CiWaitOptions {
  commit?: string;
  repo?: string;
  timeout?: string;
  json?: boolean;
}

/** A full sha as is; an abbreviation is resolved in the current checkout. */
async function fullSha(commit: string, deps: GitHubWaitCliDeps): Promise<string> {
  if (/^[0-9a-f]{40}$/i.test(commit)) return commit.toLowerCase();
  const resolved = /^[0-9a-f]{4,39}$/i.test(commit)
    ? (await deps.git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]).catch(() => '')).trim()
    : '';
  if (!/^[0-9a-f]{40}$/.test(resolved)) throw new WaitUsageError(`--commit ${commit} is not a commit in this checkout. Fetch it, or pass the full 40-character SHA.`);
  return resolved;
}

function describeCi(ci: CiAnswer | null): string {
  if (!ci?.sha) return 'no CI run seen yet';
  const deciding = ci.suites.filter((suite) => suite.isCi);
  const state = deciding.length === 0 ? 'CI has not started' : deciding.map((suite) => `${suite.name} ${suite.conclusion ?? suite.status}`).join(', ');
  return `${ci.sha.slice(0, 8)}: ${state}`;
}

export async function ciWaitCommand(branch: string | undefined, options: CiWaitOptions, deps: GitHubWaitCliDeps): Promise<number> {
  const timeoutMs = parseWaitTimeout(options.timeout ?? DEFAULT_WAIT_TIMEOUT);
  const repository = options.repo ?? await originRepository(deps);
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository)) throw new WaitUsageError(`--repo must be owner/repo; got ${repository}.`);
  // With no --commit, the wait keeps the commit the first answer names, so a later push does not move it.
  let sha = options.commit === undefined ? null : await fullSha(options.commit, deps);

  return runWaitLoop({
    verb: 'pan ci wait',
    subject: `CI of ${repository}${branch ? `@${branch}` : ''}`,
    timeoutMs,
    json: options.json === true,
    path: () => `/api/github/ci/${repository}/wait?${new URLSearchParams({ ...(branch ? { branch } : {}), ...(sha ? { sha } : {}) }).toString()}`,
    describe: (answer) => {
      const ci = answer['ci'] as CiAnswer | null;
      sha ??= ci?.sha ?? null;
      return describeCi(ci);
    },
    fallback: async () => {
      // One read cannot show a newer head, so it never decides "superseded" or a cancelled run.
      if (!sha) return null;
      const { MAIN_CI_WORKFLOW_FILE } = await import('../../lib/ci/project-ci-github.js');
      const runs = (JSON.parse(await deps.gh(['api', `repos/${repository}/actions/runs?head_sha=${sha}&per_page=20`])) as {
        workflow_runs: Array<{ name: string; path: string; status: string; conclusion: string | null }>;
      }).workflow_runs;
      const suites = runs.filter((run) => run.path.endsWith(`/${MAIN_CI_WORKFLOW_FILE}`)).map(({ name, status, conclusion }) => ({ name, status, conclusion, isCi: true }));
      const outcome = ciWaitOutcome({ sha, ciSuites: suites, firstSeenAt: Date.now(), head: null, confirmed: false, hasCiWorkflow: true }, Date.now());
      return outcome ? { outcome, line: describeCi({ sha, suites }) } : null;
    },
  }, deps);
}

export function registerCiCommands(program: Command, deps: () => GitHubWaitCliDeps = defaultGitHubWaitCliDeps): void {
  const ci = program.command('ci').description('CI: wait for a commit\'s CI result without polling GitHub');
  ci.command('wait [branch]')
    .description('Block until CI finishes on a commit of a branch (default: the default branch\'s newest CI commit)')
    .option('--commit <sha>', 'The commit to wait on')
    .option('--repo <owner/repo>', 'The repository (default: this checkout\'s origin)')
    .option('--timeout <duration>', 'Give up after this long, at most 6h', DEFAULT_WAIT_TIMEOUT)
    .option('--json', 'Print the final answer as one JSON line')
    .action(async (branch: string | undefined, options: CiWaitOptions) => {
      const resolved = deps();
      await exitWith(() => ciWaitCommand(branch, options, resolved), resolved);
    });
}
