/** PAN-7580: a refused merge in the derived state of its issue (`derived-issue-state.ts`). */
import type { DerivedIssueState, DerivedPrState } from '@overdeck/contracts';
import { type MergeRefusal, mergeRefusalText, openMergeRefusal, refusalNeedsPerson, shortHead } from '../cloister/merge-refusal.js';
import { readPipelineJournal } from '../cloister/pipeline-journal.js';
import type { LoadedPr } from './gitlab-mr-listing.js';

/** What `IssueStateFacts` holds about the merge. */
interface MergeFacts {
  readonly mergeRefusal?: MergeRefusal;
  readonly pr?: DerivedPrState;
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
  if (!refusal || !pr || pr.merged || facts.prMerged || facts.issueOpen === false || facts.operatorDecisionOpen === true) return null;
  if (!refusal.approved && facts.prApprovedAtHead !== true) return null;
  if (pr.reviewState === 'changes-requested' || pr.checks === 'red' || pr.mergeable === false) return null;
  return { text: mergeRefusalText(refusal, pr.number), url: pr.url };
}
