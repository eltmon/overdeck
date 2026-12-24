/**
 * PAN-7238: merges that gave the project's slot back to wait for new checks.
 *
 * The wait lives on the in-memory merge run (`MergeRun.checkWait`), so it ends
 * with the run. After a restart the queue entry or the auto-merge row, whose
 * head and approval are on disk and on the forge, starts a new one.
 */
import type { GitHubPullRequestState } from '../../../lib/github-app.js';
import type { PrFacts } from '../../../lib/cloister/pr-facts.js';
import { checkOverlap, readStaleChecks, type StaleChecks, type StaleChecksInput } from '../../../lib/cloister/stale-checks.js';
import { listMergeRuns, type MergeRun } from './merge-queue-service.js';

const READ_ATTEMPTS = 3;
const READ_DELAY_MS = 2_000;

/** What a merge waits for, in the words the queue, the board and `pan merge` show. */
export function checksWaitNote(number: number | null | undefined, facts?: Partial<Pick<PrFacts, 'pendingChecks' | 'checks' | 'mergeable'>>): string {
  const pr = number ? `#${number}` : 'the pull request';
  if (facts?.pendingChecks) return `waits for ${facts.pendingChecks} check${facts.pendingChecks === 1 ? '' : 's'} of ${pr}`;
  if (facts?.checks === 'green' && facts.mergeable === null) return `waits until GitHub knows whether ${pr} can merge`;
  return `waits for the checks of ${pr}`;
}

/** {@link readStaleChecks}, tried three times: one failed read must not end a merge. */
export async function readStaleChecksAtDoor(input: StaleChecksInput, read: typeof readStaleChecks = readStaleChecks): Promise<StaleChecks> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read(input);
    } catch (error) {
      if (attempt >= READ_ATTEMPTS) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, READ_DELAY_MS));
    }
  }
}

/**
 * GitHub computes mergeability again after every merge. "Not known yet" is no
 * reason to bring a branch up to date, which costs a whole CI run, so an open
 * pull request is read again a few times before the merge door decides.
 */
export async function settledPullRequestState(read: () => Promise<GitHubPullRequestState>): Promise<GitHubPullRequestState> {
  let state = await read();
  for (let attempt = 1; attempt < READ_ATTEMPTS && state.state === 'OPEN' && !state.merged && state.mergeable === null; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, READ_DELAY_MS));
    state = await read();
  }
  return state;
}

/**
 * Why a merge with stale checks must not start its new checks yet, or null.
 * Another merge that changes the same area runs its checks now. When it lands,
 * checks started before that would be stale again, so this one waits. Only an
 * older wait counts, so two merges never wait for each other.
 */
export function recheckHold(
  issueId: string,
  repository: string,
  files: readonly string[],
  since: number = Number.POSITIVE_INFINITY,
  runs: readonly MergeRun[] = listMergeRuns(),
): string | null {
  for (const run of runs) {
    const wait = run.checkWait;
    if (run.phase !== 'queued' || !wait || run.issueId === issueId.toUpperCase()) continue;
    if (wait.repository !== repository || wait.since >= since) continue;
    const overlap = checkOverlap(files, wait.files);
    if (overlap) return `waits for the checks of #${wait.number} (${run.issueId}), which also changes ${overlap}`;
  }
  return null;
}
