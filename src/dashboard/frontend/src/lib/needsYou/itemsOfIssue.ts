import { questionIssueIds } from '../agentQuestions';
import { flywheelRowIssueIds, type NeedsYou, type NeedsYouItem } from '../selectors/needsYou';

/**
 * The Needs-you items of one issue, also a question and a Flywheel request that only name it (PAN-8026). A request of
 * its agent, such as a sign-in, has the issue on the request and not on the item (PAN-8033).
 */
export function itemsOfIssue(items: readonly NeedsYouItem[], issueId: string): NeedsYouItem[] {
  const id = issueId.toUpperCase();
  return items.filter(({ issueId: own, decision, flywheel }) => own?.toUpperCase() === id
    || decision?.agentRequest?.issueId?.toUpperCase() === id
    || (decision?.agentQuestion !== undefined && questionIssueIds(decision.agentQuestion).includes(id))
    || (flywheel !== undefined && flywheelRowIssueIds(flywheel).includes(id)));
}

/**
 * The items with what this tab closed without an answer put back, for the issue itself (PAN-8026): Escape puts the
 * question window aside, not the question. Both lists have one item for one issue, so what asks there is joined.
 */
export function withPutAside({ items, dismissed }: NeedsYou): NeedsYouItem[] {
  const rest = new Map(dismissed.map((item) => [item.key, item]));
  const joined = items.map((item) => {
    const aside = rest.get(item.key);
    if (!aside) return item;
    rest.delete(item.key);
    return { ...item, subject: item.subject ?? aside.subject, subjects: [...(item.subjects ?? []), ...(aside.subjects ?? [])] };
  });
  return [...joined, ...rest.values()];
}
