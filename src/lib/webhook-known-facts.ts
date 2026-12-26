/**
 * PAN-7396: what a webhook handler needs beyond its payload, without a request
 * where this machine knows it already. The GitHub state store has applied the
 * event before the handlers run. Undefined or false means: ask GitHub.
 */
import { isCiTestRollupCheck } from './cloister/verification-tests-mode.js';
import { resolveCiHead } from './ci/project-ci-github.js';
import { gitHubLocalState, type LocalPullRequest } from './github-state/local-state.js';
import { createLookAgain } from './github-state/look-again.js';

/** The PR of a branch at exactly this commit, open. `finished` when the branch's PR is known to have merged. */
export function knownPullRequestAtHead(repository: string, branch: string, sha: string): LocalPullRequest | 'finished' | undefined {
  const pr = gitHubLocalState()?.pullRequestByHead(repository, branch)?.value;
  if (pr?.headSha?.toLowerCase() !== sha.toLowerCase()) return undefined;
  if (pr.state === 'open') return pr;
  return pr.state === 'merged' ? 'finished' : undefined;
}

/** Each green shard sends an event; only the last one can make the test job green. A lost event must not hide that for long. */
const shardLooks = createLookAgain(2 * 60_000);

/** Whether another test check of this head still runs, so its test job cannot have passed yet. */
export function otherTestChecksRun(repository: string, number: number, sha: string): boolean {
  const pr = gitHubLocalState()?.pullRequest(repository, number)?.value;
  if (!pr?.checksRead || pr.headSha !== sha) return false;
  const running = pr.checkRows.some((row) => isCiTestRollupCheck(row)
    && (row.status ? row.status.toLowerCase() !== 'completed' : (row.state ?? '').toLowerCase() === 'pending'));
  if (!running) return false;
  const key = `${repository}#${number}@${sha}`.toLowerCase();
  if (shardLooks.due(key)) {
    shardLooks.looked(key);
    return false;
  }
  return true;
}

const MAX_ASKED_SUITES = 500;
const ciHeads = new Map<string, string | null>();
const askedSuites = new Set<string>();

/**
 * `resolveCiHead` for one check suite. A suite at the known CI head is that
 * head's. Another one is asked about when it appears and once more when it
 * ended: GitHub may list the push run only after the suite's first event.
 */
export async function ciHeadForSuite(repository: string, branch: string, suite: { id: number | string; sha: string; completed: boolean }): Promise<string | null> {
  const of = `${repository}@${branch}`.toLowerCase();
  const id = `${of}#${suite.id}:${suite.completed}`;
  const known = ciHeads.get(of);
  if (known !== undefined && (known === suite.sha || askedSuites.has(id))) return known;
  const head = await resolveCiHead(repository, branch);
  ciHeads.set(of, head);
  askedSuites.add(id);
  if (askedSuites.size > MAX_ASKED_SUITES) askedSuites.delete(askedSuites.values().next().value!);
  return head;
}

export function resetWebhookKnownFactsForTests(): void {
  shardLooks.clear();
  ciHeads.clear();
  askedSuites.clear();
}
