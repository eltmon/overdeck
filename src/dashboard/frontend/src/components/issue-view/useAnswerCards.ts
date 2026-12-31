import { itemsOfIssue, withPutAside } from '../../lib/needsYou/itemsOfIssue';
import { useNeedsYou, type NeedsYouItem } from '../../lib/selectors/needsYou';
import { isAnsweredOnCard } from '../needsYou/DecisionAnswer';

/**
 * The cards of the issue that wait for an answer. The top band shows them, and `IssueDetail` reads the same list, so
 * that both agree about when a card is open (PAN-8234).
 */
export function useAnswerCards(issueId: string): NeedsYouItem[] {
  return itemsOfIssue(withPutAside(useNeedsYou()), issueId).filter(isAnsweredOnCard);
}
