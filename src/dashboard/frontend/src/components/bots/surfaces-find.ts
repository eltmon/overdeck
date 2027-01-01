/**
 * PAN-8200: what waits for the operator at each bot, where a job is, and what goes when a person may not see a bot any more.
 *
 * All of it is made from the lists the server gives this person, so nobody finds here what they could not open there.
 */
import type { Query, QueryClient } from '@tanstack/react-query';
import type { BotDirectory, ManagedBotChatView, ManagedBotItem, ManagedBotItemSummary, ManagedBotPlaceKey, ManagedBotRoomSummary, ManagedBotWaitingEffect, ManagedBotWorkProgress } from '@overdeck/contracts';

import { stepName } from './apps-step';
import { plain } from './bot-text';
import { searchTextOf } from './items-board';
import { MANAGED_BOT_AUTHORITY_QUERY_KEY } from './managedBotAuthorityApi';
import { type BotsTarget, MANAGED_BOT_CHATS_QUERY_KEY } from './managedBotChatsApi';
import { MANAGED_BOT_ITEMS_QUERY_KEY } from './managedBotItemsApi';
import { MANAGED_BOT_ROOMS_QUERY_KEY, type RoomList } from './managedBotRoomsApi';
import { MANAGED_BOT_ROUTES_QUERY_KEY } from './managedBotRoutesApi';
import { MANAGED_BOT_RULES_QUERY_KEY } from './managedBotRulesApi';
import { MANAGED_BOT_WORK_QUERY_KEY } from './managedBotWorkApi';

export interface BotDecision {
  /** One step and one question have one id, in whatever list they stand. */
  readonly id: string;
  readonly botId: string;
  readonly text: string;
  readonly target: BotsTarget;
}

export const stepTarget = (effectId: string): BotsTarget => ({ view: 'approvals', step: effectId });
/** One job on the page of its bot, with its chat, its workers, its evidence and what it waits for. */
export const jobTarget = (bot: string, job: { work: string } | { item: string }): BotsTarget => ({ bot, view: 'work', ...job });
export const itemTarget = (itemId: string): BotsTarget => ({ view: 'items', item: itemId });

/** What a person has to answer, decide or do, each once. A step often waits in an item as well. */
export function decisionsOf(waiting: readonly ManagedBotWaitingEffect[], items: readonly (ManagedBotItem | ManagedBotItemSummary)[]): BotDecision[] {
  const found = new Map<string, BotDecision>();
  for (const entry of waiting) {
    const { id, botId } = entry.effect;
    found.set(`consent:${id}`, { id: `consent:${id}`, botId, text: `Approval: ${stepName(entry)}`, target: stepTarget(id) });
  }
  for (const item of items) {
    if (item.detail !== 'full' || item.state === 'done' || item.state === 'canceled') continue;
    const { decision, botId } = item;
    const title = plain(item.title);
    if (decision?.yours) {
      const id = `${decision.kind}:${decision.id}`;
      if (!found.has(id)) found.set(id, { id, botId, text: decision.kind === 'question' ? `Question: ${plain(decision.title)}` : `Approval: ${plain(decision.action)}`, target: decision.kind === 'question' ? itemTarget(item.id) : stepTarget(decision.id) });
    } else if (decision === null && item.assignee.kind === 'operator') found.set(`item:${item.id}`, { id: `item:${item.id}`, botId, text: `For you: ${title}`, target: itemTarget(item.id) });
  }
  return [...found.values()];
}

export const roomTarget = ({ id, hostId, role }: Pick<ManagedBotRoomSummary, 'id' | 'hostId' | 'role'>): BotsTarget => ({ view: 'rooms', room: id, ...(role === 'owner' ? {} : { host: hostId }) });
export const roomPlace = ({ id, hostId }: Pick<ManagedBotRoomSummary, 'id' | 'hostId'>): ManagedBotPlaceKey => `room:${hostId}/${id}`;

export interface Found {
  readonly key: string;
  readonly title: string;
  readonly about: string;
  readonly target: BotsTarget;
}

export interface Findable {
  readonly directory: BotDirectory | undefined;
  readonly items: readonly (ManagedBotItem | ManagedBotItemSummary)[];
  readonly chats: readonly ManagedBotChatView[];
  readonly rooms: readonly ManagedBotRoomSummary[];
  readonly work: readonly ManagedBotWorkProgress[];
  readonly isOperator: boolean;
}

export const ITEM_WORDS: Record<ManagedBotItem['state'], string> = { planned: 'planned', working: 'at work', waiting: 'waiting', 'needs-you': 'needs a decision', done: 'done', canceled: 'canceled' };

/** Bots first, then jobs, then conversations. Every word has to be in it. */
export function find(words: string, { directory, items, chats, rooms, work, isOperator }: Findable): Found[] {
  const wanted = words.toLowerCase().split(/\s+/).filter(Boolean);
  const fits = (...texts: readonly (string | null | undefined)[]): boolean => {
    const text = texts.filter(Boolean).join('\n').toLowerCase();
    return wanted.every((word) => text.includes(word));
  };
  const names = new Map((directory?.bots ?? []).map(({ id, name }) => [id, plain(name)]));
  const found: Found[] = [];
  for (const bot of directory?.bots ?? []) {
    if (bot.kind === 'connected') {
      if (fits(bot.name, bot.product)) found.push({ key: `client:${bot.id}`, title: plain(bot.name), about: 'Connected bot', target: { client: bot.id } });
    } else if (fits(bot.name, `@${bot.handle}`, bot.purpose, bot.hostLabel)) {
      found.push({ key: `bot:${bot.id}`, title: bot.name, about: `Bot on ${plain(bot.hostLabel)}${bot.status === 'active' ? '' : `, ${bot.status}`}`, target: { bot: bot.id, host: bot.hostId, view: 'home' } });
    }
  }
  for (const item of items) {
    if (!names.has(item.botId) || !fits(searchTextOf(item, isOperator))) continue;
    found.push({ key: `item:${item.id}`, title: plain(item.detail === 'full' ? item.title : item.summary), about: `Item of ${names.get(item.botId)}, ${ITEM_WORDS[item.state]}`, target: itemTarget(item.id) });
  }
  for (const { work: { id, botId, target, issueId }, state } of work) {
    if (!names.has(botId) || !fits(target.ref, target.url, issueId, names.get(botId))) continue;
    found.push({ key: `work:${id}`, title: plain(target.ref), about: `Work of ${names.get(botId)}, ${state}`, target: jobTarget(botId, { work: id }) });
  }
  for (const chat of chats) {
    if (!names.has(chat.botId) || chat.kind === 'home' || !fits(chat.title)) continue;
    found.push({ key: `chat:${chat.id}`, title: plain(chat.title), about: `Chat with ${names.get(chat.botId)}${chat.closedAt === null ? '' : ', closed'}`, target: { bot: chat.botId, chat: chat.id } });
  }
  for (const room of rooms) {
    if (fits(room.name, room.projectKey)) found.push({ key: roomPlace(room), title: plain(room.name), about: `Room on ${plain(room.hostLabel)}${room.isClosed ? ', closed' : ''}`, target: roomTarget(room) });
  }
  return found;
}

/** The bots, clients and rooms this browser was last allowed to see. */
const lastSeen = new WeakMap<QueryClient, { directory?: ReadonlySet<string>; rooms?: ReadonlyMap<string, string> }>();

const without = (queryClient: QueryClient, lost: ReadonlySet<string>): void =>
  queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey.some((part) => typeof part === 'string' && lost.has(part)) });

/** What was read about a bot, a client or a room goes from the browser when the server does not list it any more. */
export function forgetLost(queryClient: QueryClient, now: { readonly directory?: BotDirectory; readonly rooms?: RoomList }): void {
  const before = lastSeen.get(queryClient) ?? {};
  const lost = new Set<string>();
  if (now.directory) {
    const ids = new Set(now.directory.bots.map(({ id }) => id));
    for (const id of before.directory ?? []) if (!ids.has(id)) lost.add(id);
    before.directory = ids;
  }
  if (now.rooms) {
    const { rooms, unreachable } = now.rooms;
    const ids = new Map(rooms.map(({ id, hostLabel }) => [id, hostLabel]));
    // The rooms of a computer that is away are missing from the list, and nobody took them away.
    const kept = [...before.rooms ?? []].filter(([id, host]) => !ids.has(id) && unreachable.includes(host));
    for (const [id, host] of before.rooms ?? []) if (!ids.has(id) && !unreachable.includes(host)) lost.add(id);
    before.rooms = new Map([...ids, ...kept]);
  }
  lastSeen.set(queryClient, before);
  if (lost.size === 0) return;
  const chats = queryClient.getQueryData<ManagedBotChatView[]>(MANAGED_BOT_CHATS_QUERY_KEY);
  for (const { id, botId, session } of chats ?? []) {
    if (!lost.has(botId)) continue;
    lost.add(id);
    if (session !== null) lost.add(session);
  }
  if (chats) queryClient.setQueryData(MANAGED_BOT_CHATS_QUERY_KEY, chats.filter(({ id }) => !lost.has(id)));
  const items = queryClient.getQueryData<(ManagedBotItem | ManagedBotItemSummary)[]>(MANAGED_BOT_ITEMS_QUERY_KEY);
  for (const { id, botId } of items ?? []) if (lost.has(botId)) lost.add(id);
  if (items) queryClient.setQueryData(MANAGED_BOT_ITEMS_QUERY_KEY, items.filter(({ id }) => !lost.has(id)));
  without(queryClient, lost);
  // These lists and their details name the bot in their contents. What a page shows is read again, and the rest goes.
  for (const queryKey of [MANAGED_BOT_AUTHORITY_QUERY_KEY, MANAGED_BOT_WORK_QUERY_KEY, MANAGED_BOT_ROOMS_QUERY_KEY, MANAGED_BOT_RULES_QUERY_KEY, MANAGED_BOT_ROUTES_QUERY_KEY]) {
    queryClient.removeQueries({ queryKey, type: 'inactive' });
    void queryClient.invalidateQueries({ queryKey });
  }
}

/** What was read about the bots, on all of their pages. */
export const isBotQuery = ({ queryKey: [first] }: Pick<Query, 'queryKey'>): boolean => typeof first === 'string' && (first.startsWith('managed-bot') || first === 'bot-tasks');

/** The server refuses the whole list: nothing that was read about bots stays. */
export function forgetAll(queryClient: QueryClient, directoryKey: readonly string[]): void {
  lastSeen.delete(queryClient);
  queryClient.removeQueries({ predicate: (query) => isBotQuery(query) && query.queryKey[0] !== directoryKey[0] });
  queryClient.getQueryCache().find({ queryKey: directoryKey, exact: true })?.setState({ data: undefined });
}
