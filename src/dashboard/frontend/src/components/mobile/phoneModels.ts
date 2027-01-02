/**
 * What the phone app may do with the model of a conversation (PAN-8567), and the model lists it offers.
 *
 * `modelChoiceOf` follows the server: `switch-model` takes a new model only before the first session and for
 * a live Pi; everything else needs a new conversation. `switch-model` does not check whether the program
 * can run the model when the program stays, so `switchHarnessOf` asks the policy for every model.
 */
import { getHarnessBehavior } from '@overdeck/contracts';
import { keepPreviousData, queryOptions, type QueryClient } from '@tanstack/react-query';

import { readAvailableModels, readHarnessPolicy, readOpenRouterModels } from '../../lib/modelCatalogRead';
import { conversationMessagesQueryKey } from '../chat/useConversationMessagesStream';
import type { MessagesResponse } from '../chat/messagesQuery';
import type { Conversation } from '../CommandDeck/ConversationList';
import { HARNESS_OPTIONS, modelGroupsOf, type AvailableModelsAnswer, type Harness, type HarnessPolicyDecisions, type ModelGroup, type OpenRouterModelsAnswer, type PickerModel } from '../shared/ModelPicker';

export type ModelChoice = 'agent' | 'elsewhere' | 'starting' | 'switch' | 'switch-live' | 'fresh' | 'handoff';

/** The program a conversation runs with. */
export const harnessOf = (conversation: Conversation): Harness => conversation.harness ?? 'claude-code';

/** The first case that fits wins. `empty`: nothing was written in the conversation yet. */
export function modelChoiceOf(conversation: Conversation, { agentId, empty }: { agentId?: string; empty: boolean }): ModelChoice {
  if (agentId) return 'agent';
  if (conversation.origin === 'linked' || conversation.origin === 'vault') return 'elsewhere';
  if (conversation.startWait || (conversation.forkStatus && conversation.forkStatus !== 'failed')) return 'starting';
  if (!conversation.claudeSessionId && !conversation.sessionAlive) return 'switch';
  // The field the server's `switch-model` asks for a live session: Pi and Oh My Pi.
  if (getHarnessBehavior(harnessOf(conversation)).usesRpcFifo && conversation.sessionAlive && conversation.status !== 'ended') return 'switch-live';
  return empty ? 'fresh' : 'handoff';
}

/**
 * Whether the transcript on screen has nothing in it. Without an answer, or while the server still looks for
 * the transcript, it counts as not empty. It reads the cache of the panel and never mounts a query on it.
 */
export function isEmptyTranscript(client: QueryClient, name: string): boolean {
  const cached = client.getQueryData<MessagesResponse>(conversationMessagesQueryKey(name));
  return cached !== undefined && !cached.error && !cached.discovering
    && cached.messages.length === 0 && cached.workLog.length === 0 && !cached.history?.hasOlder;
}

/** The program `row` runs with after a switch, or null when the policy allows none. A live session keeps its program. */
export function switchHarnessOf(row: PickerModel, current: Harness, decisions: HarnessPolicyDecisions, live: boolean): Harness | null {
  const programs = row.harness ? [row.harness] : [current, 'claude-code' as const, ...HARNESS_OPTIONS.map(({ id }) => id)];
  return programs.find((harness) => (!live || harness === current) && decisions[row.id]?.[harness]?.allowed === true) ?? null;
}

/** The groups with the models a switch can take. */
export function switchableGroups(groups: readonly ModelGroup[], current: Harness, decisions: HarnessPolicyDecisions, live: boolean): ModelGroup[] {
  return groups
    .map((group) => ({ ...group, models: group.models.filter((row) => switchHarnessOf(row, current, decisions, live) !== null) }))
    .filter((group) => group.models.length > 0);
}

/** Rejects when the models cannot be read. OpenRouter's list is an addition: without it the others are still offered. */
export const phoneModelsQuery = queryOptions({
  queryKey: ['available-models', 'phone'],
  queryFn: async () => {
    const [available, openRouter] = await Promise.all([
      readAvailableModels<AvailableModelsAnswer>(),
      readOpenRouterModels<OpenRouterModelsAnswer>().catch((): OpenRouterModelsAnswer => ({})),
    ]);
    return modelGroupsOf(available, openRouter);
  },
  // The phone app reads every query again each minute; these lists are large and hardly change.
  refetchInterval: false,
});

/** Which program runs which of `modelIds`. */
export const phonePolicyQuery = (modelIds: readonly string[]) => queryOptions({
  queryKey: ['harness-policy', 'phone', modelIds],
  queryFn: async (): Promise<HarnessPolicyDecisions> => {
    const { decisions } = await readHarnessPolicy<HarnessPolicyDecisions[string]>(modelIds);
    // The shared read does not look at the status, and a refusal has no decisions.
    if (Object.keys(decisions).length === 0) throw new Error('Failed to load which program runs which model');
    return decisions;
  },
  refetchInterval: false,
  // The list stays while a slow gateway adds its models.
  placeholderData: keepPreviousData,
});
