/**
 * PAN-7396: what a webhook handler needs beyond its payload, without a request
 * where this machine knows it already. The GitHub state store has applied the
 * event before the handlers run. Undefined or false means: ask GitHub.
 */
import { isCiTestRollupCheck } from './cloister/verification-tests-mode.js';
import { resolveCiHead } from './ci/main-runs.js';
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

/**
 * Whether another test check of this head still runs, so its test job cannot have passed yet. A list of checks that was
 * not read is read first: it costs what one look at the pull request costs, and serves every later event (PAN-7529).
 */
export async function otherTestChecksRun(repository: string, number: number, sha: string): Promise<boolean> {
  const local = gitHubLocalState();
  let pr = local?.pullRequest(repository, number)?.value;
  const missing = pr?.headSha === sha && !pr.checksRead;
  if (missing && local?.readChecks) {
    await local.readChecks(repository, number);
    pr = local.pullRequest(repository, number)?.value;
  }
  if (!pr?.checksRead || pr.headSha !== sha) return false;
  const running = pr.checkRows.some((row) => isCiTestRollupCheck(row)
    && (row.status ? row.status.toLowerCase() !== 'completed' : (row.state ?? '').toLowerCase() === 'pending'));
  if (!running) return false;
  const key = `${repository}#${number}@${sha}`.toLowerCase();
  // A list that was just read holds what a lost event would have said.
  if (!missing && shardLooks.due(key)) {
    shardLooks.looked(key);
    return false;
  }
  if (missing) shardLooks.looked(key);
  return true;
}

const MAX_ASKED_SUITES = 500;
const ciHeads = new Map<string, string | null>();
const askedSuites = new Set<string>();

/**
 * `resolveCiHead` for one check suite. A suite at the known CI head is that
 * head's. Another one is asked about when it appears and once more when it
 * ended: GitHub may list the push run only after the suite's first event.
 *
 * PAN-7561: a `workflow_run` event names the workflow of its suite, and the ring of commits has it. Once it knows this
 * suite's, and the runs were read since the start, it also knows the newest commit with a CI run: that run was listed or sent an event.
 */
export async function ciHeadForSuite(repository: string, branch: string, suite: { id: number | string; sha: string; completed: boolean }): Promise<string | null> {
  const of = `${repository}@${branch}`.toLowerCase();
  const id = `${of}#${suite.id}:${suite.completed}`;
  const known = ciHeads.get(of);
  if (known !== undefined && (known === suite.sha || askedSuites.has(id))) return known;
  const { ciHeadSaidByEvents } = await import('../dashboard/server/services/github-wait/commit-ring.js');
  const said = ciHeadSaidByEvents(repository, branch, suite.sha, String(suite.id));
  if (said !== null) {
    ciHeads.set(of, said);
    return said;
  }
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
