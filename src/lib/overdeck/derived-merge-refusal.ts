/** PAN-7580: a refused merge in the derived state of its issue (`derived-issue-state.ts`). */
import type { DerivedIssueState, DerivedLocalReview, DerivedPrState } from '@overdeck/contracts';
import { type MergeRefusal, mergeRefusalText, openMergeRefusal, refusalNeedsPerson, shortHead } from '../cloister/merge-refusal.js';
import { readPipelineJournal } from '../cloister/pipeline-journal.js';
import type { LoadedPr } from './gitlab-mr-listing.js';

/** What `IssueStateFacts` holds about the merge. */
interface MergeFacts {
  readonly mergeRefusal?: MergeRefusal;
  readonly pr?: DerivedPrState;
  readonly localReview?: DerivedLocalReview;
  readonly prMerged: boolean;
  readonly issueOpen: boolean | null;
  readonly operatorDecisionOpen?: boolean;
  readonly prApprovedAtHead?: boolean;
}

/** What the journal in `folder` says about a refused merge of the head the pull request has now, when it needs a person. */
export function mergeRefusalFact(folder: string, pr: LoadedPr | null | undefined): { mergeRefusal?: MergeRefusal } {
  if (!pr || pr.merged) return {};
  const refusal = openMergeRefusal(readPipelineJournal(folder));
  const head = pr.openHeads ? null : shortHead(pr.headSha); // Several pull requests have no one head to compare.
  return refusal && refusalNeedsPerson(refusal) && !(refusal.head && head && refusal.head !== head) ? { mergeRefusal: refusal } : {};
}

/**
 * The refused merge a person has to act on, in words. An open question of the agent stands for it. A conflict, failed
 * checks and a review that asked for changes go to the agent, so they are no matter for a person either.
 */
export function stuckMerge(facts: MergeFacts): NonNullable<DerivedIssueState['mergeRefusal']> | null {
  const { mergeRefusal: refusal, pr } = facts;
  if (refusal && facts.localReview) {
    // PAN-8021: no pull request, so the row opens the issue. A conflict and a missing check go to the agent.
    const { reviewState, checks, mergeable, merged } = facts.localReview;
    return !merged && reviewState === 'approved' && checks === 'green' && mergeable === true && facts.issueOpen !== false && facts.operatorDecisionOpen !== true
      ? { text: `The change is approved, but it was not merged. Solve what is named here, then press Merge on the issue page: ${refusal.reason}` }
      : null;
  }
  if (!refusal || !pr || pr.merged || facts.prMerged || facts.issueOpen === false || facts.operatorDecisionOpen === true) return null;
  if (!refusal.approved && facts.prApprovedAtHead !== true) return null;
  if (pr.reviewState === 'changes-requested' || pr.checks === 'red' || pr.mergeable === false) return null;
  return { text: mergeRefusalText(refusal, pr.number), url: pr.url };
}

/** PAN-8021: the same for an issue without a pull request: the journal entry only shows it, the records decide the state. */
export function localMergeRefusalFact(folder: string, review: DerivedLocalReview): { mergeRefusal?: MergeRefusal } {
  if (review.merged) return {};
  const refusal = openMergeRefusal(readPipelineJournal(folder));
  return refusal && (refusal.head === null || refusal.head === shortHead(review.head)) ? { mergeRefusal: refusal } : {};
}
