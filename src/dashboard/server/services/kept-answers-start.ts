/**
 * PAN-7419: the primary dashboard keeps answers of GitHub over a restart
 * (`lib/kept-answers.ts`), and when its timed work last ran (PAN-7440). A peer
 * shares the home and must not write the files.
 */
import { keepMissingWorkflows } from '../../../lib/ci/project-ci-github.js';
import { KeptAnswers } from '../../../lib/kept-answers.js';
import { keepThreadCounts } from '../../../lib/cloister/unresolved-threads.js';
import { keepSubstrateIssues } from '../../../lib/flywheel/substrate-issues.js';
import { keepPullRequestAnswers } from '../../../lib/cloister/pr-facts-preview.js';
import { keepMergedPullRequestsOfBranches } from '../../../lib/overdeck/pr-listing.js';
import { keepFinishedPullRequests } from '../../../lib/overdeck/pr-listing-local.js';
import { keepMembershipAnswers, type MembershipRepository } from '../../../lib/pipeline-membership-local.js';
import { tryResolveProjectTrackerType } from '../../../lib/project-tracker-type.js';
import { getIssuePrefix, listProjectsSync } from '../../../lib/projects.js';
import { hasOwnTicketsRepository, repositoryNamesOf, ticketsRepositoryOf } from '../../../lib/projects/issues-repo.js';
import { detailsPlan } from './current-details-plan.js';
import { changedAtOf, keepIssueMrUrls } from './issue-mr-url.js';
import { keepLookedUpIssues } from './issue-title-fallback.js';
import { setKeptStarts } from './kept-starts.js';
import { keepLastProjectCi } from './github-wait/project-ci-view.js';
import { keepWatchedCi } from './red-main-watch.js';

let ci: KeptAnswers<unknown> | null = null;

/** The repositories a pipeline gather may ask GitHub about: it refuses a project without an issue prefix. */
function membershipRepositories(): MembershipRepository[] {
  return listProjectsSync().flatMap(({ config }) => {
    if (!getIssuePrefix(config)) return [];
    const isGitHub = tryResolveProjectTrackerType(config) === 'github';
    // PAN-8020: two rows when the tickets are kept apart from the code.
    const own = hasOwnTicketsRepository(config) ? ticketsRepositoryOf(config) : null;
    return repositoryNamesOf(config).map((repository) => ({
      repository, issues: isGitHub && (!hasOwnTicketsRepository(config) || repository === `${own?.owner}/${own?.repo}`),
    }));
  });
}

/** Before anything reads GitHub. */
export function startKeptAnswers(options: { isPeerDashboard: boolean }): void {
  if (options.isPeerDashboard) return;
  ci = new KeptAnswers('ci');
  keepWatchedCi(ci);
  keepLastProjectCi(ci);
  keepMissingWorkflows(ci);
  keepMembershipAnswers(new KeptAnswers('membership'), membershipRepositories, (repository) => detailsPlan()?.asksAlong(repository) ?? true);
  keepLookedUpIssues(new KeptAnswers('issues'));
  setKeptStarts(new KeptAnswers('starts'));
  const pullRequests = new KeptAnswers<unknown>('pull-requests');
  keepPullRequestAnswers(pullRequests);
  keepFinishedPullRequests(pullRequests);
  keepMergedPullRequestsOfBranches(pullRequests, changedAtOf);
  const pages = new KeptAnswers<unknown>('pages');
  keepThreadCounts(pages);
  keepSubstrateIssues(pages);
  keepIssueMrUrls(pages);
}

/** For the CI refill, which is told when it starts. */
export const keptCi = (): KeptAnswers<unknown> | undefined => ci ?? undefined;
