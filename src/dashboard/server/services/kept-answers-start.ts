/**
 * PAN-7419: the primary dashboard keeps answers of GitHub over a restart
 * (`lib/kept-answers.ts`), and when its timed work last ran (PAN-7440). A peer
 * shares the home and must not write the files.
 */
import { KeptAnswers } from '../../../lib/kept-answers.js';
import { keepPullRequestAnswers } from '../../../lib/cloister/pr-facts-preview.js';
import { keepFinishedPullRequests } from '../../../lib/overdeck/pr-listing-local.js';
import { keepMembershipAnswers } from '../../../lib/pipeline-membership-local.js';
import { setKeptStarts } from './kept-starts.js';
import { keepWatchedCi } from './red-main-watch.js';

let ci: KeptAnswers<unknown> | null = null;

/** Before anything reads GitHub. */
export function startKeptAnswers(options: { isPeerDashboard: boolean }): void {
  if (options.isPeerDashboard) return;
  ci = new KeptAnswers('ci');
  keepWatchedCi(ci);
  keepMembershipAnswers(new KeptAnswers('membership'));
  setKeptStarts(new KeptAnswers('starts'));
  const pullRequests = new KeptAnswers<unknown>('pull-requests');
  keepPullRequestAnswers(pullRequests);
  keepFinishedPullRequests(pullRequests);
}

/** For the CI refill, which is told when it starts. */
export const keptCi = (): KeptAnswers<unknown> | undefined => ci ?? undefined;
