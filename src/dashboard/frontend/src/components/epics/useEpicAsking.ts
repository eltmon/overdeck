/** How many conversations of a kept epic wait for the operator: the page's own rule, for the epic's rows elsewhere (PAN-7139). */
import type { EpicSummary } from '@overdeck/contracts';

import { useWorkspaceRegistry } from '../frame/useWorkspacesSectionRows';
import { epicConversations } from '../issue-detail/useIssueConversations';
import { useAskingConversations } from './useEpicList';

/** Call it only where an epic is shown: it polls the conversation list. */
export function useEpicAsking({ key, ticketKeys }: Pick<EpicSummary, 'key' | 'ticketKeys'>): number {
  const conversations = useAskingConversations();
  const registry = useWorkspaceRegistry();
  return epicConversations(conversations, key, ticketKeys ?? [], registry).filter((row) => row.asks !== null).length;
}
