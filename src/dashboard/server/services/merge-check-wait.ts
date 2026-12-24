/** PAN-7238: what a merge that waits for the forge says, and the read that avoids a needless wait. */
import type { GitHubPullRequestState } from '../../../lib/github-app.js';
import type { PrFacts } from '../../../lib/cloister/pr-facts.js';

const READ_ATTEMPTS = 3;
const READ_DELAY_MS = 2_000;

/** What a merge waits for, in the words the queue, the board and `pan merge` show. */
export function checksWaitNote(number: number | null | undefined, facts?: Partial<Pick<PrFacts, 'pendingChecks' | 'checks' | 'mergeable'>>): string {
  const pr = number ? `#${number}` : 'the pull request';
  if (facts?.pendingChecks) return `waits for ${facts.pendingChecks} check${facts.pendingChecks === 1 ? '' : 's'} of ${pr}`;
  if (facts?.checks === 'green' && facts.mergeable === null) return `waits until GitHub knows whether ${pr} can merge`;
  return `waits for the checks of ${pr}`;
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
