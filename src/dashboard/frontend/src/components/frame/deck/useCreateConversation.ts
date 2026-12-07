/**
 * useCreateConversation — create a conversation and open it in the deck
 * (PAN-5293 WI-5, moved from CommandDeck's createConversationForProject).
 *
 * `create` POSTs `/api/conversations` with the newConversationDefaults model,
 * harness and effort, selects the conversation, opens its pane in the deck
 * (`projectKey`, else `deckKey`, else the No-project bucket), calls
 * `openInDeck` with its id and refreshes the conversation list. It resolves
 * to the new name, or to the error after toasting it.
 *
 * PAN-5343 H-D13: in the All projects deck the conversation is created in the
 * last real project (unscoped when there is none) and opens beside the
 * focused pane of the All deck.
 */

import { useCallback, useMemo } from 'react';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { MODEL_EFFORT_SUPPORT } from '../../chat/ModelPicker';
import { pickerEffortLevels, type Harness } from '../../shared/ModelPicker';
import type { ViewMode } from '../../chat/ConversationPanel';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { openConversationTab } from '../../CommandDeck/openConversationTab';
import { ALL_PROJECTS_KEY, NO_PROJECT_KEY } from '../../CommandDeck/projectsData';
import { openConversationBeside } from '../../Stage/openConversationInDeck';
import { newConversationProjectKey } from '../../../lib/lastProject';
import { usePanesStore } from '../../../lib/panesStore';
import { useCommandDeckSelection } from '../../../lib/commandDeckSelection';
import { useDeckNavigation } from './deckNavigation';
import { useNewConversationDefaults } from './newConversationDefaults';
import { resolveNewConversationModel } from '../../../lib/fallbackModel';
import { selectPlanUsage, useDashboardStore } from '../../../lib/store';
import { usageSettingsFrom } from '../../plan-usage/useUsageSettings';
import { formatClock } from '../../plan-usage/usageFormat';
import type { SettingsConfig } from '../../Settings/types';

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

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
        const { model: defaultModel, harness: defaultHarness, effort } = useNewConversationDefaults.getState();
        const harness = harnessOverride ?? defaultHarness;
        // PAN-6057 (D-12): the fallback model when the default's plan is used up; unset = never.
        const nowMs = Date.now();
        const { model, fallbackFrom } = resolveNewConversationModel({
          defaultModel,
          harness,
          fallbackModel: usageSettingsFrom(queryClient.getQueryData<SettingsConfig>(['settings'])).fallbackModel,
          snapshot: selectPlanUsage(useDashboardStore.getState()),
          nowMs,
        });
        if (fallbackFrom) {
          const reset = fallbackFrom.resetsAt ? ` · resets ${formatClock(fallbackFrom.resetsAt, nowMs)}` : '';
          toast(`Using ${model}: ${PROVIDER_NAMES[fallbackFrom.provider] ?? fallbackFrom.provider} is out of usage${reset}`);
        }
        // The fallback belongs to another provider: send no harness, so the server picks the
        // fallback's provider harness instead of pairing it with the default model's.
        const payload: Record<string, unknown> = fallbackFrom ? { model } : { model, harness };
        const effortLevels = pickerEffortLevels(model) ?? MODEL_EFFORT_SUPPORT[model as keyof typeof MODEL_EFFORT_SUPPORT];
        if (effortLevels?.length !== 0) payload.effort = effort;
        if (projectKey) payload.projectKey = projectKey;
        const trimmedMessage = message?.trim();
        if (trimmedMessage) payload.message = trimmedMessage;
        if (extras?.attachments?.length) payload.attachments = extras.attachments;
        if (extras?.draftId) payload.draftId = extras.draftId;
        if (extras?.issueId) payload.issueId = extras.issueId;
        const res = await fetch('/api/conversations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: 'Request failed' }));
          throw new Error((err as { error?: string }).error || 'Failed to create conversation');
        }
        const conv = await res.json() as Conversation;
        useCommandDeckSelection.getState().setSelectedConversation(conv.name);
        if (deckKey === ALL_PROJECTS_KEY) {
          const paneId = openConversationBeside(ALL_PROJECTS_KEY, conv.name, conv.title ?? 'Agent');
          if (viewMode) usePanesStore.getState().updatePane(ALL_PROJECTS_KEY, paneId, { viewMode });
          openInDeck({ projectKey: ALL_PROJECTS_KEY, conversationRouteKey: String(conv.id) });
        } else {
          const targetDeck = projectKey ?? deckKey ?? NO_PROJECT_KEY;
          openConversationTab(targetDeck, conv.name, conv.title ?? 'Agent', undefined, viewMode);
          openInDeck({ projectKey: targetDeck, conversationRouteKey: String(conv.id) });
        }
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
