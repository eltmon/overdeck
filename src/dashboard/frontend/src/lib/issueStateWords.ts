/**
 * issueStateWords — what an issue's state says, in the same words on every
 * surface (PAN-7616). The words name what the issue waits for. Only a closed
 * issue is called closed or complete. The first line that fits wins.
 */
import type { DerivedIssueState, DerivedOperatorPush } from '@overdeck/contracts';
import type { Issue } from '../types';
import { isInReviewAgain, presentSpan } from './issueTimes';
import { mergedWords } from './mergedWords';
import { getPipelineIssuePhase, isClosedIssue, shipRowStatus } from './pipeline-state';

/** PAN-8011: a plan is written and nobody started the work. Every surface takes the words from here. */
export const PLANNED_NOT_STARTED = 'Planned, not started';

/** PAN-8025: the button of an issue without a plan, wherever it can be started or planned. It opens the plan window. */
export const PLAN_AND_START = 'Plan and start…';

export interface IssueStateWords {
  text: string;
  /** The hover text, where there is more to say. */
  title?: string;
  /** A person has to do something, and the words name it. */
  needsYou?: boolean;
  /** Since when the words hold, in epoch ms, and `null` when nobody knows (PAN-7647). Without it the present step says it. */
  since?: number | null;
}

const OPERATOR_PUSH_WORDS: Record<DerivedOperatorPush['status'], string> = {
  push: 'Ready, waiting for your push',
  'pull-request': 'Pushed, waiting for the pull request',
  'nothing-to-push': 'Finished, nothing to push',
};

export interface IssueStateWordsInput {
  derived: DerivedIssueState | undefined;
  /** The tracker's own row. */
  issue?: Issue;
  /** Who builds the issue, or since when nobody does (`issueStanding`). */
  standing?: { text: string; title: string; kind: 'planning' | 'building' | 'waiting' | 'stalled'; sinceMs?: number | null } | null;
  now: number;
}

function reviewWords(derived: DerivedIssueState): IssueStateWords {
  const { pr, prOutsidePipeline } = derived;
  const step = presentSpan(derived.times)?.step;
  if (derived.state === 'in-review' && prOutsidePipeline) {
    return { text: prOutsidePipeline.workingConversation ? 'Built in a conversation' : 'Review never started', title: prOutsidePipeline.fix };
  }
  if (step === 'build') return { text: 'Changes requested' };
  if (derived.state === 'changes-requested') return { text: isInReviewAgain(derived) ? 'In review again' : 'Changes requested' };
  if (pr?.approvedAtHead) {
    if (pr.checks === 'red') return { text: 'Approved, a test failed' };
    if (pr.mergeable === false) return { text: 'Approved, conflicts with main' };
    if (pr.checksLeft) return { text: `Approved, ${pr.checksLeft} ${pr.checksLeft === 1 ? 'test' : 'tests'} left` };
    return { text: pr.checks === 'green' ? 'Approved, waits for the merge' : 'Approved, waits for its tests' };
  }
  if (pr?.isDraft) return { text: 'Draft pull request' };
  return { text: pr?.checks === 'red' ? 'In review, a test failed' : 'In review' };
}

/** The moment of a standing's words. The present step has it only when it is the step that the words name. */
export function standingSince(derived: DerivedIssueState | undefined, standing: NonNullable<IssueStateWordsInput['standing']>): number | null | undefined {
  if (standing.kind === 'waiting' || standing.kind === 'stalled') return standing.sinceMs ?? null;
  return presentSpan(derived?.times)?.step === (standing.kind === 'planning' ? 'plan' : 'build') ? undefined : null;
}

export function issueStateWords({ derived, issue, standing, now }: IssueStateWordsInput): IssueStateWords {
  if (derived?.state === 'closed' || (issue && isClosedIssue(issue))) return { text: 'Closed' };
  // The tracker's membership can know of the merge before the derived state does.
  const merged = derived?.state === 'merged' || (getPipelineIssuePhase(derived, issue) === 'ship' && shipRowStatus(derived, issue) === 'merged');
  if (merged) return mergedWords(derived?.closeOut, now, derived?.times?.spans.some((span) => span.step === 'restart' && span.to !== undefined));
  if (derived?.operatorPush) return { text: OPERATOR_PUSH_WORDS[derived.operatorPush.status], title: derived.operatorPush.fix };
  if (derived?.state === 'ready') return { text: 'Approved, waits for the merge', ...(derived.mergeRefusal ? { title: derived.mergeRefusal.text } : {}) };
  if (derived?.state === 'in-review' || derived?.state === 'changes-requested') return reviewWords(derived);
  if (standing) return { text: standing.text, title: standing.title, since: standingSince(derived, standing) };
  if (derived?.state === 'working' || derived?.state === 'planned') {
    // A live planner makes the state `working`.
    if (derived.plan === 'planning') return { text: 'Planning' };
    return { text: derived.state === 'working' ? 'Building' : PLANNED_NOT_STARTED };
  }
  return { text: derived?.state === 'parked' ? 'Parked' : 'Not started' };
}
