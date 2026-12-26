/**
 * PAN-7419: the primary dashboard keeps answers of GitHub over a restart
 * (`lib/kept-answers.ts`). A peer shares the home and must not write the files.
 */
import { KeptAnswers } from '../../../lib/kept-answers.js';
import { keepMembershipAnswers } from '../../../lib/pipeline-membership-local.js';
import { keepWatchedCi } from './red-main-watch.js';

let ci: KeptAnswers<unknown> | null = null;
let membership: KeptAnswers<unknown> | null = null;

/** Before anything reads GitHub. */
export function startKeptAnswers(options: { isPeerDashboard: boolean }): void {
  if (options.isPeerDashboard) return;
  ci = new KeptAnswers('ci');
  membership = new KeptAnswers('membership');
  keepWatchedCi(ci);
  keepMembershipAnswers(membership);
}

/** For the CI refill, which is told when it starts. */
export const keptCi = (): KeptAnswers<unknown> | undefined => ci ?? undefined;

/** The dashboard stops: write what the last seconds brought. */
export async function flushKeptAnswers(): Promise<void> {
  await Promise.all([ci?.flush(), membership?.flush()]);
}
