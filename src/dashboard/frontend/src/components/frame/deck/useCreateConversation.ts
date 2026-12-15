/**
 * useCreateConversation — create a conversation and open it in the deck
 * (PAN-5293 WI-5, moved from CommandDeck's createConversationForProject).
 *
 * `create` creates the conversation through `postNewConversation` (the
 * newConversationDefaults model, harness and effort), selects the
 * conversation, opens its pane in the deck (`projectKey`, else `deckKey`,
 * else the No-project bucket), calls `openInDeck` with its id and refreshes
 * the conversation list. It resolves to the new name, or to the error after
 * toasting it.
 *
 * PAN-5343 H-D13: in the All projects deck the conversation is created in the
 * last real project (unscoped when there is none) and opens beside the
 * focused pane of the All deck.
 */

import { useCallback, useMemo } from 'react';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import type { Harness } from '../../shared/ModelPicker';
import type { ViewMode } from '../../chat/ConversationPanel';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { openConversationTab } from '../../CommandDeck/openConversationTab';
import { ALL_PROJECTS_KEY, NO_PROJECT_KEY } from '../../CommandDeck/projectsData';
import { openConversationBeside } from '../../Stage/openConversationInDeck';
import { newConversationProjectKey } from '../../../lib/lastProject';
import { withDeckHistoryMode } from '../../../lib/deckHistory';
import { usePanesStore } from '../../../lib/panesStore';
import { useCommandDeckSelection } from '../../../lib/commandDeckSelection';
import { useDeckNavigation } from './deckNavigation';
import { postNewConversation } from './postNewConversation';

export type CreateConversationResult = { name: string } | { error: string };

/** The harness a launcher agent id runs on. */
export function harnessForAgent(agentId: string): Harness {
  return agentId === 'codex' ? 'codex' : agentId === 'pi' ? 'pi' : agentId === 'ohmypi' ? 'ohmypi' : 'claude-code';
}

export function useCreateConversation(deckKey: string | null, onCreated?: (conv: Conversation) => void) {
  const queryClient = useQueryClient();
  const { openInDeck } = useDeckNavigation();

  const create = useCallback(
    async (
      projectKey?: string,
      harnessOverride?: Harness,
      message?: string,
      viewMode?: ViewMode,
      /** PAN-6041: first-message attachments from a draft folder, and the issue to link. */
      extras?: { attachments?: readonly string[]; draftId?: string; issueId?: string | null },
    ): Promise<CreateConversationResult> => {
      try {
        const conv = await postNewConversation(queryClient, { projectKey, harnessOverride, message, extras });
        queryClient.setQueryData(['conversation', String(conv.id)], conv);
        queryClient.setQueryData(['conversation', conv.name], conv);
        const targetDeck = deckKey === ALL_PROJECTS_KEY ? ALL_PROJECTS_KEY : projectKey ?? deckKey ?? NO_PROJECT_KEY;
        withDeckHistoryMode('restore', () => {
          useCommandDeckSelection.getState().setSelectedConversation(conv.name);
          if (deckKey === ALL_PROJECTS_KEY) {
            const paneId = openConversationBeside(ALL_PROJECTS_KEY, conv.name, conv.title ?? 'Agent');
            if (viewMode) usePanesStore.getState().updatePane(ALL_PROJECTS_KEY, paneId, { viewMode });
          } else {
            openConversationTab(targetDeck, conv.name, conv.title ?? 'Agent', undefined, viewMode);
          }
        });
        openInDeck({ projectKey: targetDeck, conversationRouteKey: String(conv.id) });
        onCreated?.(conv);
        queryClient.invalidateQueries({ queryKey: ['conversations'] });
        return { name: conv.name };
      } catch (err) {
        console.error('[CommandDeck] Failed to create conversation:', err);
        toast.error(err instanceof Error ? err.message : 'Failed to create conversation');
        return { error: err instanceof Error ? err.message : 'Failed to create conversation' };
      }
    },
    [deckKey, onCreated, openInDeck, queryClient],
  );

  // Launch-component creator (ProjectHome / IssueOverview): a conversation in
  // the deck's project for the chosen agent. The No-project bucket creates
  // unscoped conversations (no projectKey).
  const createForAgent = useCallback(
    (agentId: string, message?: string, viewMode?: ViewMode): Promise<CreateConversationResult> => {
      return create(newConversationProjectKey(deckKey), harnessForAgent(agentId), message, viewMode);
    },
    [create, deckKey],
  );

  return useMemo(() => ({ create, createForAgent }), [create, createForAgent]);
}
