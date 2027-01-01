/** PAN-8193: the client for the budget and the upkeep of a managed bot. The operator only. See docs/managed-bots/upkeep.md. */
import type { ManagedBotBudget, ManagedBotLimits, ManagedBotLookAround, ManagedBotLookPreview, ManagedBotLookSettings, ManagedBotNextStep, ManagedBotStepDecision, ManagedBotUpkeepRun } from '@overdeck/contracts';

import { post, postOnce, read, type Unsent } from './managedBotChatsApi';
import type { ManagedBotAnswer } from './managedBotsApi';

export const upkeepKey = (botId: string, ...part: string[]) => ['managed-bot-upkeep', botId, ...part] as const;

const pathOf = (botId: string, part: string): string => `/api/managed-bots/${encodeURIComponent(botId)}/${part}`;

/** Sends one change, loads the page again and says `done`, or what went wrong. `isForm`: the form says that itself. */
export type UpkeepRun = (change: () => Promise<ManagedBotAnswer<unknown>>, done: string, options?: { isForm?: boolean }) => Promise<ManagedBotAnswer<unknown>>;

export const loadLimits = (botId: string): Promise<ManagedBotLimits> => read(pathOf(botId, 'limits'));
/** `revision`: of the budget that was on the screen, so that a change somebody else made meanwhile is not lost. */
export const changeBudget = (botId: string, budget: ManagedBotBudget, revision: number) => postOnce<ManagedBotBudget>(pathOf(botId, 'limits'), 'budget', { budget, revision });

export const loadLook = (botId: string): Promise<ManagedBotLookAround> => read(pathOf(botId, 'look'));
/** What these settings would do. Writes nothing. */
export const previewLook = (botId: string, settings: ManagedBotLookSettings) => post<ManagedBotLookPreview>(pathOf(botId, 'look'), 'preview', { action: 'preview', settings });
export const saveLook = (botId: string, settings: ManagedBotLookSettings, revision: number) => postOnce<ManagedBotLookSettings>(pathOf(botId, 'look'), 'settings', { action: 'save', settings, revision });
export const lookNow = (botId: string) => postOnce<ManagedBotUpkeepRun[]>(pathOf(botId, 'look'), 'runs', { action: 'scan' });
export const decideStep = (stepId: string, decision: Unsent<ManagedBotStepDecision>) => postOnce<ManagedBotNextStep>(`/api/managed-bots/next-steps/${encodeURIComponent(stepId)}/decide`, 'step', decision);
