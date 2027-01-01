/**
 * PAN-8200: the client for the habits of the bots, `/api/managed-bots/habits`, and what the page of a bot knows when nobody answers.
 *
 * A habit is where a form or a message starts. It allows nothing, so a screen without an answer goes on with what Overdeck does by itself.
 */
import { useQuery } from '@tanstack/react-query';
import { type ManagedBotEntry, type ManagedBotHabitChoices, type ManagedBotHabits, type ManagedBotHabitsView, MANAGED_BOT_HABITS } from '@overdeck/contracts';

import { postOnce, read } from './managedBotChatsApi';
import { loadBotDirectory, MANAGED_BOTS_QUERY_KEY } from './managedBotsApi';

export const MANAGED_BOT_HABITS_QUERY_KEY = ['managed-bot-habits'] as const;
const PATH = '/api/managed-bots/habits';

/** Null: those of the computer. Undefined: of no bot, so nothing is asked. */
export const useManagedBotHabits = (botId: string | null | undefined) =>
  useQuery({
    queryKey: [...MANAGED_BOT_HABITS_QUERY_KEY, botId ?? 'machine'],
    queryFn: () => read<ManagedBotHabitsView>(botId == null ? PATH : `${PATH}?bot=${encodeURIComponent(botId)}`),
    enabled: botId !== undefined, staleTime: 15_000, retry: false, networkMode: 'always',
  });

/** What counts now. A person who may not see the habits has those of Overdeck. */
export const useHabitsOf = (botId: string | undefined): ManagedBotHabits => useManagedBotHabits(botId).data?.habits ?? MANAGED_BOT_HABITS;

export const saveManagedBotHabits = (bot: string | null, choices: ManagedBotHabitChoices, revision: number) =>
  postOnce<ManagedBotHabitsView>(PATH, null, { bot, choices, revision });

export const useBotDirectory = () => useQuery({ queryKey: MANAGED_BOTS_QUERY_KEY, queryFn: loadBotDirectory, refetchInterval: 5000, retry: false, networkMode: 'always' });

/** Why nothing new can start at a bot now, or null. Without an entry the server says it. */
export function whyNotReady(bot: Pick<ManagedBotEntry, 'name' | 'status' | 'hostLabel' | 'availability'> | undefined, isOverdeckAway: boolean): string | null {
  if (isOverdeckAway) return 'Overdeck does not answer now.';
  if (!bot) return null;
  if (bot.status !== 'active') return `${bot.name} is ${bot.status}.`;
  switch (bot.availability) {
    case 'available': return null;
    case 'connecting': return `${bot.hostLabel} is connecting.`;
    case 'unavailable': return `${bot.hostLabel} is offline.`;
    case 'not-linked': return `${bot.hostLabel} is no longer linked.`;
  }
}

export function useWhyNotReady(botId: string): string | null {
  const directory = useBotDirectory();
  return whyNotReady(directory.data?.bots.find((bot): bot is ManagedBotEntry => bot.kind === 'managed' && bot.id === botId), directory.isError);
}
