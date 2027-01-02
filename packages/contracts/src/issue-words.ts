/**
 * PAN-8028: the words for the state of an issue. Every list and view takes them
 * from here, so one issue reads the same everywhere. `issueStateWords` in the
 * dashboard decides which of them an issue gets, and adds the headline and the
 * sentence. `npm run lint:state-words` fails on a state word written elsewhere.
 */
export const ISSUE_WORDS = {
  needsYou: 'Needs you',
  closed: 'Closed',
  merged: 'Merged',
  awaitingPush: 'Ready, waiting for your push',
  awaitingPullRequest: 'Pushed, waiting for the pull request',
  nothingToPush: 'Finished, nothing to push',
  ready: 'Approved, waits for the merge',
  approvedWaitsForTests: 'Approved, waits for its tests',
  approvedTestFailed: 'Approved, a test failed',
  approvedConflicts: 'Approved, conflicts with main',
  changesRequested: 'Changes requested',
  inReviewAgain: 'In review again',
  inReview: 'In review',
  inReviewTestFailed: 'In review, a test failed',
  draft: 'Draft pull request',
  reviewNeverStarted: 'Review never started',
  builtInConversation: 'Built in a conversation',
  building: 'Building',
  planning: 'Planning',
  plannedNotStarted: 'Planned, not started',
  /** The plan is ready, and Docker has no free network for the workspace (PAN-8174). */
  waitsForDockerRoom: 'Waits for room in Docker',
  // A ticket that goes on after a merged part; `{merged}` and `{next}` are numbers (PAN-8466).
  partPlanning: 'Part {merged} is merged. Part {next} is being planned',
  partBuilding: 'Part {merged} is merged. Part {next} is being built',
  partWaiting: 'Part {merged} is merged. Part {next} waits for its agent',
  parked: 'Parked',
  notStarted: 'Not started',
  // Before the name of the tracker, where only the tracker knows of the work: "In progress in Linear" (PAN-8035).
  inProgressIn: 'In progress in',
  inReviewIn: 'In review in',
  /** The group of Work, not the word of one issue: that says `plannedNotStarted` or `planning` (PAN-8035). */
  planned: 'Planned',
  // Until the state of the issue knows the answer that the person gave (PAN-8027).
  sendingAnswer: 'Sending your answer',
  answerSent: 'Answer sent',
} as const;

export type IssueWord = (typeof ISSUE_WORDS)[keyof typeof ISSUE_WORDS];
