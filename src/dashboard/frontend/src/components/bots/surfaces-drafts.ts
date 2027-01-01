/**
 * PAN-8200: what a person has written to the bots and not sent: messages to a chat, notes on an item and posts to a room.
 *
 * It outlives the page that shows it. On a phone it also outlives the app, which the system ends at any time and which loads its page again
 * for another computer: `useKeptBotDrafts` keeps it in the storage of the phone, apart for each computer. Files are not kept, and nothing in
 * here is ever sent by itself: a person presses Send.
 */
import { useLayoutEffect } from 'react';
import { create } from 'zustand';
import type { ManagedBotHandoffKind } from '@overdeck/contracts';

export interface ChatDraft {
  readonly text: string;
  /** `id` once Overdeck has the file. */
  readonly files: readonly { readonly file: File; readonly id?: string }[];
  /** '' is no project. Used only for a chat that is made with this message. */
  readonly project: string;
  /** Names the chat that is made with this message, so a second try gives the same chat. */
  readonly operationId: string;
}
/** The first change of a draft gives it an id of its own, so two new chats never share one. */
export const BLANK_DRAFT: ChatDraft = { text: '', files: [], project: '', operationId: '' };

export interface ItemDraft {
  kind: 'write' | 'assign' | 'done';
  text: string;
  /** The id of a bot, or 'operator'. */
  to: string;
}
export interface RoomDraft { text: string; direct: boolean; kind: ManagedBotHandoffKind; files: File[]; at: string }

type Drafts<T> = Readonly<Record<string, T>>;
/** By bot and chat. */
export const useChatDrafts = create<{ drafts: Drafts<ChatDraft> }>(() => ({ drafts: {} }));
/** By item. */
export const useItemDrafts = create<{ drafts: Drafts<ItemDraft | null> }>(() => ({ drafts: {} }));
/** By computer and room. */
export const useRoomDrafts = create<{ drafts: Drafts<RoomDraft> }>(() => ({ drafts: {} }));

const KEY = 'overdeck.bots.drafts:';
interface Kept { chats: Drafts<ChatDraft>; items: Drafts<ItemDraft>; rooms: Drafts<RoomDraft> }
const NOTHING: Kept = { chats: {}, items: {}, rooms: {} };

function readKept(machine: string): Kept {
  try {
    const value = JSON.parse(localStorage.getItem(KEY + machine) ?? 'null') as Partial<Kept> | null;
    return { ...NOTHING, ...value };
  } catch {
    return NOTHING;
  }
}

const written = <T extends { text: string }>(drafts: Drafts<T | null>): Drafts<T> =>
  Object.fromEntries(Object.entries(drafts).flatMap(([key, draft]) => (draft && draft.text !== '' ? [[key, 'files' in draft ? { ...draft, files: [] } : draft]] : []))) as Drafts<T>;

function write(machine: string): void {
  const kept: Kept = { chats: written(useChatDrafts.getState().drafts), items: written(useItemDrafts.getState().drafts), rooms: written(useRoomDrafts.getState().drafts) };
  try {
    if (Object.values(kept).every((drafts) => Object.keys(drafts).length === 0)) localStorage.removeItem(KEY + machine);
    else localStorage.setItem(KEY + machine, JSON.stringify(kept));
  } catch {
    // Without storage the drafts last until the page loads again.
  }
}

/** The computer whose drafts are in the stores. */
let current: string | null = null;

/** On a phone: the drafts for `machine` and for no other one, until the app has no page of it any more. */
export function useKeptBotDrafts(machine: string): void {
  useLayoutEffect(() => {
    if (current !== machine) {
      const kept = readKept(machine);
      current = machine;
      useChatDrafts.setState({ drafts: kept.chats });
      useItemDrafts.setState({ drafts: kept.items });
      useRoomDrafts.setState({ drafts: kept.rooms });
    }
    const ends = [useChatDrafts, useItemDrafts, useRoomDrafts].map((store) => store.subscribe(() => write(machine)));
    return () => { for (const end of ends) end(); };
  }, [machine]);
}

/** Forgets what was written for computers that the phone does not know any more. */
export function keepBotDraftsOf(machines: readonly string[]): void {
  if (current !== null && !machines.includes(current)) {
    current = null;
    useChatDrafts.setState({ drafts: {} });
    useItemDrafts.setState({ drafts: {} });
    useRoomDrafts.setState({ drafts: {} });
  }
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(KEY) && !machines.includes(key.slice(KEY.length))) localStorage.removeItem(key);
  } catch {
    // Without storage there is nothing to forget.
  }
}
