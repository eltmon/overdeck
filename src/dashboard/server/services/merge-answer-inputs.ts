/**
 * PAN-7575: everything the pass that queues merges judges, and who tells it when that changes.
 *
 * The pass runs once a minute. It asks GitHub only for what stands on a pull request (`look: true`), and leaves that out
 * while events show that it cannot have changed. All else is checked locally in each pass, so leaving out the look holds
 * none of it back. A new input does not compile without its line. An input that the code imports by itself, and does not
 * take as a dependency, is listed in `IMPORTED_INPUTS` by hand: nothing finds a missing one there.
 */
import type { MergeGateDeps } from '../../../lib/cloister/merge-gate.js';
import type { PrFacts } from '../../../lib/cloister/pr-facts.js';
import type { AutoMergeSchedulerDeps } from './auto-merge-scheduler.js';
import type { AutoMergePolicyDeps } from './auto-merge-door-policy.js';

export interface MergeInput {
  /** Who tells it when this changes. */
  from: string;
  /** Only a look at GitHub brings it, so an event that touches it must lead to one (`touchesVerdict` in `pr-events.ts`). */
  look: boolean;
}

const standsOnPullRequest: MergeInput = { from: 'a review, or a comment that carries a verdict', look: true };
const localState: MergeInput = { from: 'the local GitHub state: events and the pulse', look: false };
const thisMachine: MergeInput = { from: 'settings, files and the database of this machine, read in each pass', look: false };
const issueList: MergeInput = { from: 'the issue list: events and its schedule', look: false };
const noInput: MergeInput = { from: 'no input: it acts, writes or reports', look: false };

export const MERGE_FACTS = {
  issueId: thisMachine, forge: localState, url: localState, number: localState, exists: localState,
  open: localState, merged: localState, closed: localState, draft: localState, headSha: localState, headBranch: localState,
  mergeable: localState, mergeableState: localState,
  checks: localState, pendingChecks: localState, testChecks: localState, testCheckFailures: localState, checkFailures: localState, testJobSucceeded: localState,
  reviewDecision: standsOnPullRequest, approved: standsOnPullRequest, approvedAtHead: standsOnPullRequest, approvedAt: standsOnPullRequest,
  changesRequested: standsOnPullRequest, uatVerdict: standsOnPullRequest,
  ciNone: thisMachine, headPipeline: { from: 'GitLab, asked live', look: false },
  error: { from: 'the look that failed; it is made again after 5 minutes', look: true }, verdictUnknown: { from: 'the look that failed; it is made again after 5 minutes', look: true },
} satisfies Record<keyof PrFacts, MergeInput>;

export const MERGE_GATE_INPUTS = {
  getFacts: { from: 'see MERGE_FACTS', look: true }, readReviews: standsOnPullRequest,
  overdeckLogins: { from: 'kept from the last look', look: false },
  ciTestsRequired: thisMachine, isDeftPipeline: thisMachine, deftGuard: thisMachine, repoGuards: thisMachine, acceptanceEvidence: thisMachine,
  uatRequired: { from: 'the labels of the issue, the project and the global setting, asked in each pass that sees a failed UAT', look: false },
} satisfies Record<keyof MergeGateDeps, MergeInput>;

export const MERGE_POLICY_INPUTS = {
  getIssueLabels: issueList, isIssueClosed: issueList,
  getProjectAutoMergeDefault: thisMachine, isRequireUatBeforeMerge: thisMachine, isTrainOn: thisMachine, droppedFromBatch: thisMachine,
} satisfies Record<keyof AutoMergePolicyDeps, MergeInput>;

export const MERGE_PASS_INPUTS = {
  listProjects: thisMachine, forgeOf: thisMachine, spanningHome: thisMachine, spanningIssues: thisMachine, env: thisMachine,
  listCandidates: localState, isUnjudged: { from: 'the events themselves', look: false },
  listMergeSetCandidates: { from: 'each member repository, asked again after a refusal', look: false },
  listSpanningCandidates: { from: 'each member repository, asked again after a refusal', look: false },
  policyRefusal: { from: 'see MERGE_POLICY_INPUTS', look: false }, mergeGate: { from: 'see MERGE_GATE_INPUTS', look: true },
  deftHold: thisMachine, latestAutoMerge: thisMachine, mergeSetPr: thisMachine,
  schedule: noInput, rereview: noInput, now: noInput, log: noInput, isCurrent: noInput, onProject: noInput, notify: noInput,
} satisfies Record<keyof AutoMergeSchedulerDeps, MergeInput>;

export const IMPORTED_INPUTS: Record<string, MergeInput> = {
  isRedMainRepair: thisMachine,
  externalMergeRefusal: thisMachine,
  // These two do not keep a PR out of the queue: the executor asks them each 30 seconds while the merge waits in it.
  releaseAutoMergeHold: thisMachine,
  redMainHold: { from: 'the watch of the main branch', look: false },
};
