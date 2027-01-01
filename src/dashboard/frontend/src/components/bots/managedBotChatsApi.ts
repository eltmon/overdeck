/**
 * PAN-8188 WI-3: the client for the chats with managed bots, `/api/managed-bots/chats`, and the address of a chat.
 *
 * A message is stored before the server answers. A send that got no answer keeps its operation id, so the same text
 * sent again to the same chat is the same message.
 */
import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import type { ManagedBotAdoptionPreview, ManagedBotChatAction, ManagedBotChatFile, ManagedBotChatMember, ManagedBotChatMessage, ManagedBotChatView, ManagedBotEntry } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { answerOf, type ManagedBotAnswer, UNREACHABLE, unreachable } from './managedBotsApi';
import { isPhonePage } from '../../lib/phonePage';
import { pushPhonePath, replacePhonePath } from '../mobile/phoneHistory';
import { stateForVisit } from './surfaces-back';

export const MANAGED_BOT_CHATS_QUERY_KEY = ['managed-bot-chats'] as const;

export interface ManagedBotChatPage {
  chat: ManagedBotChatView;
  messages: ManagedBotChatMessage[];
  hasMore: boolean;
  members: ManagedBotChatMember[];
}

/** `code` tells a chat that is gone from a server that does not answer. */
export class ManagedBotChatError extends Error {
  constructor(message: string, readonly code: string | null) {
    super(message);
  }
}

export async function read<T>(path: string): Promise<T> {
  const response = await fetch(path).catch(() => null);
  if (!response) throw new ManagedBotChatError(UNREACHABLE, 'unreachable');
  const body = (await response.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
  if (!response.ok || !body) throw new ManagedBotChatError(body?.error ?? `Request failed (${response.status})`, body?.code ?? null);
  return body;
}

export async function loadManagedBotChats(): Promise<ManagedBotChatView[]> {
  const { chats } = await read<{ chats?: ManagedBotChatView[] }>('/api/managed-bots/chats');
  if (!Array.isArray(chats)) throw new ManagedBotChatError('Overdeck gave no list of chats.', null);
  return chats;
}

export const loadManagedBotChat = (chatId: string, before: number | null): Promise<ManagedBotChatPage> =>
  read(`/api/managed-bots/chats/${encodeURIComponent(chatId)}${before === null ? '' : `?before=${before}`}`);

export async function post<T>(path: string, key: string | null, body: unknown): Promise<ManagedBotAnswer<T>> {
  try {
    return await answerOf<T>(await fetch(path, { method: 'POST', headers: await dashboardMutationJsonHeaders(), body: JSON.stringify(body) }), key);
  } catch {
    return unreachable;
  }
}

/** Makes the chat, or gives the one there is: for a Home, for the same thread, and for the same operation id. */
export const openManagedBotChat = (
  botId: string,
  /** Without `project`, a Home takes the only project of the bot; null is no project. */
  chat: { kind: 'home'; project?: string | null } | { kind: 'side'; project?: string | null; title?: string } & ({ thread: string } | { operationId: string }),
) => post<ManagedBotChatView>(`/api/managed-bots/${botId}/chats`, 'chat', chat);

const unanswered = new Map<string, string>();

/** A change that got no answer keeps its operation id, so the same change sent again is done once. */
export async function postOnce<T>(path: string, key: string | null, change: object): Promise<ManagedBotAnswer<T>> {
  const request = JSON.stringify([path, change]);
  const operationId = unanswered.get(request) ?? crypto.randomUUID();
  unanswered.set(request, operationId);
  const answer = await post<T>(path, key, { ...change, operationId });
  // Neither of these says whether the change was saved.
  if (answer.ok || (answer.failure.code !== 'unreachable' && answer.failure.code !== 'request-failed')) unanswered.delete(request);
  return answer;
}

/** Leaves out the operation id of each kind of change, which `postOnce` adds. */
export type Unsent<T> = T extends unknown ? Omit<T, 'operationId'> : never;

export const sendManagedBotChatMessage = (chatId: string, text: string, files: readonly string[] = []) =>
  postOnce<ManagedBotChatMessage>(`/api/managed-bots/chats/${chatId}/messages`, 'message', { text, files });

/** A file as the server takes it. */
export async function fileContent(file: File): Promise<ManagedBotAnswer<{ name: string; type: string; contentBase64: string }>> {
  const contentBase64 = await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
  if (contentBase64 === '') return { ok: false, failure: { code: 'file-refused', error: 'The file is empty, or the browser could not read it.' } };
  return { ok: true, value: { name: file.name, type: file.type, contentBase64 } };
}

export async function addManagedBotChatFile(chatId: string, file: File): Promise<ManagedBotAnswer<ManagedBotChatFile>> {
  const content = await fileContent(file);
  return content.ok ? post(`/api/managed-bots/chats/${chatId}/files`, 'file', content.value) : content;
}

/** The computer of a bot, and whether it is there. */
export const computerOf = ({ hostLabel, availability }: Pick<ManagedBotEntry, 'hostLabel' | 'availability'>): string =>
  `${hostLabel}${availability === 'available' ? '' : availability === 'connecting' ? ' (connecting)' : ' (offline)'}`;

export const managedBotChatFileUrl = (fileId: string): string => `/api/managed-bots/files/${fileId}`;

/** The changed chat, or the changed message. */
export const actOnManagedBotChat = (chatId: string, action: ManagedBotChatAction) =>
  post<unknown>(`/api/managed-bots/chats/${chatId}/state`, 'message' in action ? 'message' : 'chat', action);

export const previewManagedBotAdoption = (botId: string, conversation: string) =>
  post<ManagedBotAdoptionPreview>(`/api/managed-bots/${botId}/chats/preview-adoption`, 'preview', { conversation });

export const adoptConversation = (botId: string, preview: Pick<ManagedBotAdoptionPreview, 'conversation' | 'token'>) =>
  post<ManagedBotChatView>(`/api/managed-bots/${botId}/chats/adopt`, 'chat', { conversation: preview.conversation, token: preview.token, kind: 'home' });

const ADDRESS_FIELDS = ['bot', 'chat', 'host', 'room', 'item', 'work', 'step', 'client', 'view', 'save', 'send', 'rule', 'route', 'account', 'messenger', 'job'] as const;
type BotsView = 'home' | 'work' | 'activity' | 'automations' | 'memory' | 'apps' | 'upkeep' | 'people' | 'rooms' | 'new-room' | 'items' | 'approvals' | 'rules' | 'accounts' | 'library' | 'import' | 'job' | 'create' | 'connect' | 'manage';
export type BotsTarget = { [Field in Exclude<(typeof ADDRESS_FIELDS)[number], 'view'>]?: string } & { view?: BotsView };

/** `/bots?bot=<id>&chat=<id>`. `view=home`, `work` (with `work` or `item` for one job), `activity` and `automations` are the other pages of a bot (PAN-8200). `chat` is also `home` or `new`: a chat is made with its first message. `view=memory` is what the bot knows and can use (PAN-8189), `view=apps` the accounts that were connected for it, with `chat` for the one to go back to (PAN-8197), `view=upkeep` what it may spend and how it keeps itself in order (PAN-8193), `view=people` who may use it and which bots it may ask, `/bots?view=rooms` the rooms, with `room=<id>` and `host=<computer>` for one (PAN-8198), `/bots?view=items` what the bots promised to do, `/bots?view=approvals` the steps that wait for the operator (PAN-8190), `/bots?view=rules` what gives them work by itself, with `rule=new` or `rule=<id>` for the form (PAN-8192), `/bots?view=accounts` the accounts they answer in, with `route` for the form (PAN-8194) and `messenger=new` or `messenger=<provider>:<id>` for a bot of Telegram or Discord (PAN-8195), `/bots?send=<address>` sends an issue or a pull request to a bot (PAN-8191), and `/bots?view=library` are the ready-made jobs, with `job=<id>` for one, `view=import` takes over a bot from another tool, and `view=job` with a bot is where that bot comes from (PAN-8199). `replace`: Back does not come here again. `host` is the computer of the bot or the room, `view=items&item=` one item, `view=approvals&step=` one step that waits, or what became of it, and `client=` a bot that was connected (PAN-8200). `view=manage` is the page without any of them, which a phone opens from the list. */
export const botsPath = (target: BotsTarget): string => {
  const query = new URLSearchParams(Object.entries(target).filter(([, value]) => value !== undefined)).toString();
  return `/bots${query === '' ? '' : `?${query}`}`;
};

/** The same page in the phone shell, which has its own history for each tab and machine. */
export const phoneBotsPath = (path: string): string => `/m${path}`;

/** How often somebody asked for the address that was open already. Its page is there, and it opens again what was closed on it. */
export const useAskedAgain = create<{ times: number }>(() => ({ times: 0 }));

export function goToBots(target: BotsTarget, { replace = false } = {}): void {
  const path = isPhonePage() ? phoneBotsPath(botsPath(target)) : botsPath(target);
  if (path === `${window.location.pathname}${window.location.search}`) useAskedAgain.setState(({ times }) => ({ times: times + 1 }));
  if (isPhonePage()) return (replace ? replacePhonePath : pushPhonePath)(phoneBotsPath(botsPath(target)));
  window.history[replace ? 'replaceState' : 'pushState'](stateForVisit(replace), '', botsPath(target));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function subscribe(changed: () => void): () => void {
  window.addEventListener('popstate', changed);
  return () => window.removeEventListener('popstate', changed);
}

/** A bot can also be named with its computer, as `bot=<host>/<id>`. */
export function useBotsAddress(): Record<(typeof ADDRESS_FIELDS)[number], string | null> {
  const params = new URLSearchParams(useSyncExternalStore(subscribe, () => window.location.search));
  const address = Object.fromEntries(ADDRESS_FIELDS.map((field) => [field, params.get(field)])) as Record<(typeof ADDRESS_FIELDS)[number], string | null>;
  const [host, id] = address.bot?.split('/') ?? [];
  return id === undefined ? address : { ...address, bot: id, host: address.host ?? host ?? null };
}
