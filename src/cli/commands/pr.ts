/**
 * `pan pr wait <pr> --until checks|review|merged|mergeable` (PAN-6698 WI-8):
 * block until a pull request gets there, without polling GitHub. Exit codes:
 * `WAIT_EXIT` in `github-wait-loop.ts`.
 */
import type { Command } from 'commander';

import { isPrWaitCondition, PR_WAIT_CONDITIONS, prWaitOutcome } from '../../dashboard/server/services/github-wait/predicates.js';
import type { CheckRow } from '../../lib/ci/checks-rule.js';
import {
  DEFAULT_WAIT_TIMEOUT, dashboardGet, defaultGitHubWaitCliDeps, exitWith, originRepository, parseWaitTimeout, runWaitLoop, WaitUsageError,
  type GitHubWaitCliDeps,
} from './github-wait-loop.js';
import { isRallyId } from '../../lib/issue-id-pattern.js';

const PR_URL = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i;

interface PrTarget {
  host: string;
  repository: string;
  number: number;
}

interface PrFacts {
  state: 'open' | 'merged' | 'closed';
  checks: 'green' | 'red' | 'pending';
  reviewState: Parameters<typeof prWaitOutcome>[1]['reviewState'];
  mergeable: boolean | null;
}

function describePr(pr: PrFacts, headSha: string | null): string {
  const mergeable = pr.mergeable === null ? 'mergeable unknown' : pr.mergeable ? 'mergeable' : 'conflicting';
  return `${pr.state}${headSha ? ` at ${headSha.slice(0, 8)}` : ''}, checks ${pr.checks}, review ${pr.reviewState}, ${mergeable}`;
}

/** A PR URL, a number in the current checkout's repository, or an issue id; null when only the dashboard could resolve it and it is down. */
async function resolveTarget(text: string, deps: GitHubWaitCliDeps): Promise<PrTarget | null> {
  const url = PR_URL.exec(text);
  if (url) return { host: url[1]!.toLowerCase(), repository: url[2]!, number: Number(url[3]) };
  const number = /^#?(\d+)$/.exec(text);
  if (number) return { host: 'github.com', repository: await originRepository(deps), number: Number(number[1]) };
  if (!isRallyId(text) && !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(text)) throw new WaitUsageError(`${text} is not a PR URL, a PR number or an issue id.`);
  const answer = await dashboardGet(`/api/github/pull-requests/by-issue/${encodeURIComponent(text)}`, deps);
  if (!answer) return null;
  if (answer.status === 200) return answer.body['key'] as PrTarget;
  throw new WaitUsageError(answer.status === 404 ? `${text.toUpperCase()} has no pull request from its feature branch.` : `${text}: ${String(answer.body['error'])}`);
}

export async function prWaitCommand(text: string, options: { until?: string; timeout?: string; json?: boolean }, deps: GitHubWaitCliDeps): Promise<number> {
  const until = options.until;
  if (!isPrWaitCondition(until)) throw new WaitUsageError(`--until must be one of ${PR_WAIT_CONDITIONS.join(', ')}.`);
  const timeoutMs = parseWaitTimeout(options.timeout ?? DEFAULT_WAIT_TIMEOUT);
  const target = await resolveTarget(text, deps);
  const host = target && target.host !== 'github.com' ? `&host=${encodeURIComponent(target.host)}` : '';

  return runWaitLoop({
    verb: 'pan pr wait',
    subject: target ? `PR ${target.repository}#${target.number}` : `PR of ${text.toUpperCase()}`,
    timeoutMs,
    json: options.json === true,
    path: () => `/api/github/pull-requests/${target?.repository}/${target?.number}/wait?until=${until}${host}`,
    describe: (answer) => {
      const pr = answer['pr'] as { snapshot: PrFacts; headSha: string | null } | null;
      return pr ? describePr(pr.snapshot, pr.headSha) : 'not read yet';
    },
    fallback: async () => {
      const selector = target ? [String(target.number), '--repo', `${target.host}/${target.repository}`] : [`feature/${text.toLowerCase()}`];
      const row = JSON.parse(await deps.gh(['pr', 'view', ...selector, '--json', 'url,state,headRefOid,mergeable,reviewDecision,statusCheckRollup'])) as {
        url: string; state: string; headRefOid: string | null; mergeable: string; reviewDecision: string | null;
        statusCheckRollup: CheckRow[];
      };
      const { toChecksState, toReviewState } = await import('../../lib/overdeck/derived-issue-state.js');
      const { confirmedChecksState } = await import('../../lib/ci/head-checks.js');
      const state = row.state.toLowerCase() as PrFacts['state'];
      const mergeable = row.mergeable === 'MERGEABLE' ? true : row.mergeable === 'CONFLICTING' ? false : null;
      // PAN-6339: only a `checks` wait acts on green, so only it confirms green. A failed read decides nothing.
      const confirm = until === 'checks' && state === 'open';
      const [, prHost = 'github.com', repository = '', number] = PR_URL.exec(row.url) ?? [];
      const facts: PrFacts = {
        state,
        checks: confirm
          ? await confirmedChecksState(row.statusCheckRollup, { repository, number: Number(number), sha: row.headRefOid, mergeable }, async (path) => (
            // The host is always named: `GH_HOST` would redirect an unqualified read.
            JSON.parse(await deps.gh(['api', path, '--hostname', prHost])) as unknown
          ))
          : toChecksState(row.statusCheckRollup),
        reviewState: toReviewState(row.reviewDecision, false),
        mergeable,
      };
      const outcome = prWaitOutcome(until, facts);
      return outcome ? { outcome, line: describePr(facts, row.headRefOid) } : null;
    },
    // An issue id the dashboard could not resolve has no route to wait on: only the direct read is left.
  }, target ? deps : { ...deps, fetch: () => Promise.reject(new Error('dashboard unavailable')) });
}

export function registerPrCommands(program: Command, deps: () => GitHubWaitCliDeps = defaultGitHubWaitCliDeps): void {
  const pr = program.command('pr').description('Pull requests: wait for checks, review, mergeability or merge without polling GitHub');
  pr.command('wait <pr>')
    .description('Block until a pull request (URL, number or issue id) meets a condition')
    // Not `requiredOption`: Commander would exit 1, which here means "checks failed".
    .option('--until <condition>', `What to wait for (required): ${PR_WAIT_CONDITIONS.join(' | ')}`)
    .option('--timeout <duration>', 'Give up after this long, at most 6h', DEFAULT_WAIT_TIMEOUT)
    .option('--json', 'Print the final answer as one JSON line')
    .action(async (text: string, options: { until?: string; timeout?: string; json?: boolean }) => {
      const resolved = deps();
      await exitWith(() => prWaitCommand(text, options, resolved), resolved);
    });
}
