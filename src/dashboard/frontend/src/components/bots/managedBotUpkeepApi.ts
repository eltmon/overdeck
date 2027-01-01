/** PAN-8193: the client for the budget and the upkeep of a managed bot. The operator only. See docs/managed-bots/upkeep.md. */
import type { ManagedBotBudget, ManagedBotLimits } from '@overdeck/contracts';

import { postOnce, read } from './managedBotChatsApi';
import type { ManagedBotAnswer } from './managedBotsApi';

export const upkeepKey = (botId: string, ...part: string[]) => ['managed-bot-upkeep', botId, ...part] as const;

const pathOf = (botId: string, part: string): string => `/api/managed-bots/${encodeURIComponent(botId)}/${part}`;

/** Sends one change, loads the page again and says `done`, or what went wrong. `isForm`: the form says that itself. */
export type UpkeepRun = (change: () => Promise<ManagedBotAnswer<unknown>>, done: string, options?: { isForm?: boolean }) => Promise<ManagedBotAnswer<unknown>>;

export const loadLimits = (botId: string): Promise<ManagedBotLimits> => read(pathOf(botId, 'limits'));
/** `revision`: of the budget that was on the screen, so that a change somebody else made meanwhile is not lost. */
export const changeBudget = (botId: string, budget: ManagedBotBudget, revision: number) => postOnce<ManagedBotBudget>(pathOf(botId, 'limits'), 'budget', { budget, revision });
