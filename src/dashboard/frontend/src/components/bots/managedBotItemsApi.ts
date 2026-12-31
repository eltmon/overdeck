/**
 * PAN-8190 WI-3: the client for what managed bots promised to do, `/api/managed-bots/items`.
 *
 * A change that got no answer keeps its operation id, so the same change sent again is done once.
 */
import { useQuery } from '@tanstack/react-query';
import type { ManagedBotItem, ManagedBotItemChange, ManagedBotItemDetail, ManagedBotItemMove, ManagedBotItemSummary } from '@overdeck/contracts';

import { post, read } from './managedBotChatsApi';
import type { ManagedBotAnswer } from './managedBotsApi';

export const MANAGED_BOT_ITEMS_QUERY_KEY = ['managed-bot-items'] as const;

type ItemEntry = ManagedBotItem | ManagedBotItemSummary;

async function loadItems(): Promise<ItemEntry[]> {
  const { items } = await read<{ items?: ItemEntry[] }>('/api/managed-bots/items');
  if (!Array.isArray(items)) throw new Error('Overdeck gave no list of items.');
  return items;
}

// `networkMode`: as the list of bots, a browser without a network must say that it cannot reach Overdeck.
export const useManagedBotItems = () =>
  useQuery({ queryKey: MANAGED_BOT_ITEMS_QUERY_KEY, queryFn: loadItems, refetchInterval: 5000, retry: false, networkMode: 'always' });

export const useManagedBotItem = (itemId: string) =>
  useQuery({
    queryKey: [...MANAGED_BOT_ITEMS_QUERY_KEY, itemId],
    queryFn: () => read<ManagedBotItemDetail>(`/api/managed-bots/items/${encodeURIComponent(itemId)}`),
    refetchInterval: 5000, retry: false, networkMode: 'always',
  });

/** Leaves out the operation id of each kind of change, which `send` adds. */
type Unsent<T> = T extends unknown ? Omit<T, 'operationId'> : never;

const unanswered = new Map<string, string>();

async function send(path: string, change: object): Promise<ManagedBotAnswer<ItemEntry>> {
  const request = JSON.stringify([path, change]);
  const operationId = unanswered.get(request) ?? crypto.randomUUID();
  unanswered.set(request, operationId);
  const answer = await post<ItemEntry>(path, 'item', { ...change, operationId });
  // Neither of these says whether the change was saved.
  if (answer.ok || (answer.failure.code !== 'unreachable' && answer.failure.code !== 'request-failed')) unanswered.delete(request);
  return answer;
}

export const changeManagedBotItem = (itemId: string, change: Unsent<ManagedBotItemChange>) => send(`/api/managed-bots/items/${itemId}/change`, change);
export const moveManagedBotItem = (itemId: string, move: Unsent<ManagedBotItemMove>) => send(`/api/managed-bots/items/${itemId}/state`, move);
