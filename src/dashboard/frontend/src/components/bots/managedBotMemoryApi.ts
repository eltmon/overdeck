/**
 * PAN-8189 WI-3: the client for the instructions, notes, skills and connected tools of a managed bot. The server decides who
 * reads and changes what. No answer here holds a credential: an account is an id, a name and a host.
 */
import type {
  ManagedBotAbilities, ManagedBotContextPreview, ManagedBotMemory, ManagedBotNote, ManagedBotNoteChange, ManagedBotNoteHistory, ManagedBotNoteKind, ManagedBotOperationOffer,
  ManagedBotToolGrant,
} from '@overdeck/contracts';

import { post, read } from './managedBotChatsApi';
import type { ManagedBotAnswer } from './managedBotsApi';

/** Everything about one bot: a change can show in its notes, in their history and in what the bot is told. */
export const memoryKey = (botId: string, ...part: string[]) => ['managed-bot-memory', botId, ...part] as const;

export const loadMemory = (botId: string): Promise<ManagedBotMemory> => read(`/api/managed-bots/${encodeURIComponent(botId)}/memory`);
export const loadAbilities = (botId: string): Promise<ManagedBotAbilities> => read(`/api/managed-bots/${encodeURIComponent(botId)}/abilities`);
export const loadNoteHistory = (noteId: string): Promise<ManagedBotNoteHistory> => read(`/api/managed-bots/memory/${noteId}`);
/** `me`: in a chat with the caller alone. */
export const loadContext = (botId: string, audience: 'me' | 'others', project: string): Promise<ManagedBotContextPreview> =>
  read(`/api/managed-bots/${encodeURIComponent(botId)}/context?${new URLSearchParams({ audience, ...(project === '' ? {} : { project }) })}`);

const unanswered = new Map<string, string>();

/** A change that got no answer keeps its operation id, so the same change sent again is done once. */
async function once<T>(path: string, key: string, body: object): Promise<ManagedBotAnswer<T>> {
  const request = JSON.stringify([path, body]);
  const operationId = unanswered.get(request) ?? crypto.randomUUID();
  unanswered.set(request, operationId);
  const answer = await post<T>(path, key, { ...body, operationId });
  if (answer.ok || (answer.failure.code !== 'unreachable' && answer.failure.code !== 'request-failed')) unanswered.delete(request);
  return answer;
}

type WithoutId<T> = T extends unknown ? Omit<T, 'operationId'> : never;

export const addNote = (botId: string, note: { kind: ManagedBotNoteKind; project: string | null; text: string }) => once<ManagedBotNote>(`/api/managed-bots/${botId}/memory`, 'note', note);
export const changeNote = (noteId: string, change: WithoutId<ManagedBotNoteChange>) => once<unknown>(`/api/managed-bots/memory/${noteId}/change`, 'note', change);

export const decideSuggestion = (id: string, decision: { decision: 'reject' } | { decision: 'accept'; text?: string; revision?: number }) =>
  post<unknown>(`/api/managed-bots/suggestions/${id}/decide`, decision.decision === 'accept' ? 'note' : 'status', decision);

export const loadOffers = (botId: string, account: string) => post<ManagedBotOperationOffer[]>(`/api/managed-bots/${botId}/tools/offers`, 'operations', { account });
export const allowTool = (botId: string, tool: { account: string; operation: string; definition: string; asks: boolean }) => once<ManagedBotToolGrant>(`/api/managed-bots/${botId}/tools`, 'tool', tool);
export const takeToolAway = (grantId: string) => post<string>(`/api/managed-bots/tools/${grantId}/revoke`, 'status', {});
