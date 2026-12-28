/**
 * PAN-7464: why a real start looks at GitHub. From the logs of the 8 starts of 2026-12-27 between 04:14 and 12:42, first
 * 5 minutes, looks only. `github-start-open-tabs.test.ts` fails when it does not see a cause that is not explained here,
 * or sees one that is not in the list.
 *
 * `by` is one function of the chain that the ledger keeps as `at`. `starts`: the fewest and the most lines in one start.
 */
export interface StartCause {
  caller: string;
  by: string;
  starts: readonly [fewest: number, most: number];
  /** The part of a project that it brings, or null when a page shows nothing of it. `github-start-new-user.test.ts` fails without. */
  part: ProjectPart | null;
  /** Why the test does not show it. Without a reason it must. */
  notShown?: string;
}

/** What the pages show of a project. That test measures when each is there, so a new one gets a place in the first start. */
export const PROJECT_PARTS = ['tickets', 'pullRequests', 'main', 'pipelineLists', 'ciOfMain', 'linkedPullRequests'] as const;
export type ProjectPart = (typeof PROJECT_PARTS)[number];

const REPAIRED = 'repaired. The page that caused it is open here, so the test fails when it comes back';
const AN_AGENT = 'an agent has to run in that moment, and no agent runs here';

export const START_CAUSES: readonly StartCause[] = [
  { caller: 'pr-sync', by: 'readFollowedPullRequest', starts: [0, 10], part: 'linkedPullRequests', notShown: 'the first start of a new user shows it' },
  { caller: 'quota-sampler', by: 'refreshGitHubQuotaSnapshot', starts: [0, 1], part: null, notShown: 'the first start of a new user shows it' },
  { caller: 'github-state', by: 'askPulse', starts: [1, 6], part: 'pullRequests' },
  { caller: 'github-state', by: 'askFirstChecks', starts: [1, 2], part: 'pullRequests' },
  { caller: 'ui', by: 'askGitHub', starts: [0, 3], part: null },
  { caller: 'github-state', by: 'readBranchRuns', starts: [0, 3], part: 'ciOfMain' },
  { caller: 'github-state', by: 'readCommitChecks', starts: [0, 1], part: 'pullRequests', notShown: 'only when the messages about the checks of a commit and the pulse do not agree' },
  { caller: 'close-out', by: 'listVerifyingOnMainIssues', starts: [1, 1], part: null },
  { caller: 'close-out', by: 'listClosedByReferenceIssues', starts: [1, 1], part: null },
  { caller: 'close-out', by: 'readCloseOutFacts', starts: [0, 3], part: null, notShown: 'whether a merged ticket is finished; the answer is kept, so only a home without it asks' },
  { caller: 'close-out', by: 'lookIfClosed', starts: [0, 5], part: null, notShown: 'only for a closed ticket that was cleaned up a day ago and whose folder nothing keeps' },
  { caller: 'pipeline-membership', by: 'askMembership', starts: [1, 2], part: 'pipelineLists' },
  { caller: 'pipeline-membership', by: 'listIssueStatesBatched', starts: [0, 5], part: 'pipelineLists', notShown: REPAIRED },
  { caller: 'pipeline-membership', by: 'listMergedPullRequestHeadsBatched', starts: [0, 1], part: 'pipelineLists', notShown: 'only for a branch that was made while Overdeck was down' },
  { caller: 'pr-cache', by: 'listRows', starts: [1, 1], part: 'pullRequests', notShown: REPAIRED },
  { caller: 'pr-facts', by: 'askPullRequests', starts: [1, 5], part: 'pullRequests' },
  { caller: 'pr-facts', by: 'listPullRequestsForHead', starts: [0, 1], part: 'pullRequests', notShown: 'a look at a pull request that no list holds any more; here a merge asks it, as work' },
  { caller: 'pr-facts', by: 'fetchIssuePullRequestFromRef', starts: [0, 1], part: 'pullRequests', notShown: 'the approval of a pull request that merges by itself; no project here does that' },
  { caller: 'ci-repair', by: 'fillProjectCiObservation', starts: [1, 2], part: 'ciOfMain' },
  { caller: 'ci-repair', by: 'askMainCiTogether', starts: [0, 4], part: 'ciOfMain', notShown: 'the main branch of up to 10 projects that was failing before the start and moved since; none is here' },
  { caller: 'ci-repair', by: 'ciHeadForSuite', starts: [0, 1], part: 'ciOfMain' },
  { caller: 'ci-repair', by: 'confirmedChecksState', starts: [0, 2], part: 'ciOfMain', notShown: 'asked for since PAN-7641: only while somebody waits for the message' },
  { caller: 'ci-repair', by: 'readMainCiState', starts: [0, 2], part: 'ciOfMain', notShown: 'the watch of main asks only when main is red or its state is not known' },
  { caller: 'ci-repair', by: 'refreshCi', starts: [0, 8], part: 'ciOfMain', notShown: `the wait for the tests of a commit: ${AN_AGENT}` },
  // 38 at 15:13 on 2026-12-27, when the daily read of everything fell into the start. Since PAN-7656 the first read of a new repository can still take many.
  { caller: 'issue-poller', by: 'fetchGitHubIssuePiece', starts: [0, 38], part: 'tickets' },
  { caller: 'issue-poller', by: 'askIssueCounts', starts: [0, 1], part: 'tickets', notShown: 'how many tickets there are: only for a list of more than 100 that is read for the first time' },
  // Named `app-rest` in the ledger and `other` in the budget. 10 at 15:13 on 2026-12-27.
  { caller: 'other', by: 'lookUpInstallationId', starts: [0, 10], part: null, notShown: 'repaired: two lists answer for all repositories since PAN-7657, and in a start the last known answers count' },
  { caller: 'ui', by: 'readIssueMrUrl', starts: [0, 5], part: null, notShown: REPAIRED },
  // `listSubstrateIssues` when the page waits for it; behind the page the chain ends before it.
  { caller: 'ui', by: 'ask', starts: [0, 5], part: null },
  { caller: 'tracker-client', by: 'readGitHubIssueBatch', starts: [0, 1], part: 'tickets', notShown: REPAIRED },
  { caller: 'review', by: 'readGithubDiscussion', starts: [0, 1], part: null, notShown: `the comments of a pull request for its review: ${AN_AGENT}` },
  { caller: 'app-rest', by: 'checkGitHubApp', starts: [0, 2], part: null, notShown: 'the check of the GitHub App runs once a day' },
];
