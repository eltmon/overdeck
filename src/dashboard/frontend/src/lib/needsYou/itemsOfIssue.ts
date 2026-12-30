import { questionIssueIds } from '../agentQuestions';
import { flywheelRowIssueIds, type NeedsYouItem } from '../selectors/needsYou';

/** The Needs-you items of one issue, also a question and a Flywheel request that only name it (PAN-8026). */
export function itemsOfIssue(items: readonly NeedsYouItem[], issueId: string): NeedsYouItem[] {
  const id = issueId.toUpperCase();
  return items.filter(({ issueId: own, decision, flywheel }) => own?.toUpperCase() === id
    || (decision?.agentQuestion !== undefined && questionIssueIds(decision.agentQuestion).includes(id))
    || (flywheel !== undefined && flywheelRowIssueIds(flywheel).includes(id)));
}
