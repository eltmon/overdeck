/**
 * PAN-8196: what Overdeck has to remember about Messages on a Mac, in `overdeck.db`. The tables are made, and emptied when the operator
 * disconnects, by `managed-bot-messenger-records.ts`.
 *
 * - `managed_bot_messenger_chats`: the chats in which somebody sent a code, each with the people who were in it then. Overdeck reads and
 *   writes in no other chat.
 * - `managed_bot_messenger_sends`: what Overdeck sent, as a hash. Messages shows it as a message of its own account and does not say
 *   who wrote it. It is stored before it is sent, so that it is known also after a break. `after_row` is the newest message before it.
 */
import { createHash } from 'node:crypto';

import { type ManagedBotMessengerRef, managedBotMessengerDatabase as database } from './managed-bot-messenger-records.js';

export interface ManagedBotLocalchat {
  /** As Messages names it. The service and the address are in it. */
  readonly chat: string;
  readonly members: readonly string[];
  readonly isDirect: boolean;
}

interface ChatRow { chat: string; members: string; is_direct: number }
const fromRow = ({ chat, members, is_direct }: ChatRow): ManagedBotLocalchat => ({ chat, members: JSON.parse(members) as string[], isDirect: is_direct === 1 });

export function listManagedBotLocalchats({ provider, installationId }: ManagedBotMessengerRef): ManagedBotLocalchat[] {
  return database().prepare('SELECT chat, members, is_direct FROM managed_bot_messenger_chats WHERE provider = ? AND installation = ? ORDER BY at, chat').all<ChatRow>(provider, installationId).map(fromRow);
}

export function pairManagedBotLocalchat({ provider, installationId }: ManagedBotMessengerRef, { chat, members, isDirect }: ManagedBotLocalchat, nowMs: number): void {
  database().prepare('INSERT INTO managed_bot_messenger_chats (provider, installation, chat, members, is_direct, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET members = excluded.members, is_direct = excluded.is_direct, at = excluded.at')
    .run(provider, installationId, chat, JSON.stringify(members), isDirect ? 1 : 0, nowMs);
}

export function unpairManagedBotLocalchat({ provider, installationId }: ManagedBotMessengerRef, chat: string): void {
  database().prepare('DELETE FROM managed_bot_messenger_chats WHERE provider = ? AND installation = ? AND chat = ?').run(provider, installationId, chat);
}

// ---- what was sent ----

/** How long after a send its message can come. Messages stores one that hung late, and its echo must not start work. */
const CLAIM_MS = 600_000;

/** Messages can change the spaces of a text, and puts a sign where a file is. */
const hashOf = (words: string): string => createHash('sha256').update(words.normalize('NFC').replace(/[\p{Cf}\ufffc]+/gu, '').replace(/\s+/g, ' ').trim()).digest('hex');

/** Call it before the message is sent. */
export function beginManagedBotLocalchatSend({ provider, installationId }: ManagedBotMessengerRef, chat: string, afterRow: number, words: string, nowMs: number): number {
  return Number(database().prepare('INSERT INTO managed_bot_messenger_sends (provider, installation, chat, after_row, hash, at) VALUES (?, ?, ?, ?, ?, ?)').run(provider, installationId, chat, afterRow, hashOf(words), nowMs).lastInsertRowid);
}

/** It was surely not sent. */
export function dropManagedBotLocalchatSend(id: number): void {
  database().prepare('DELETE FROM managed_bot_messenger_sends WHERE id = ? AND guid IS NULL').run(id);
}

/** The message that it became; null while nobody saw it. */
export function managedBotLocalchatSendGuid(id: number): string | null {
  return database().prepare('SELECT guid FROM managed_bot_messenger_sends WHERE id = ?').get<{ guid: string | null }>(id)?.guid ?? null;
}

export function isManagedBotLocalchatSent({ provider, installationId }: ManagedBotMessengerRef, guid: string): boolean {
  return database().prepare('SELECT 1 FROM managed_bot_messenger_sends WHERE provider = ? AND installation = ? AND guid = ?').get(provider, installationId, guid) !== undefined;
}

/**
 * Whether Overdeck sent this message of its account. The newest send of the last 10 minutes with these words that became no message yet
 * becomes this one, so that an older one without a receipt does not take it.
 */
export function claimManagedBotLocalchatSend(
  ref: ManagedBotMessengerRef, { chat, row, guid, sentAtMs, words }: { readonly chat: string; readonly row: number; readonly guid: string; readonly sentAtMs: number; readonly words: string },
): boolean {
  const db = database();
  return db.transaction(() => {
    if (isManagedBotLocalchatSent(ref, guid)) return true;
    return db.prepare('UPDATE managed_bot_messenger_sends SET guid = ? WHERE id = (SELECT id FROM managed_bot_messenger_sends WHERE provider = ? AND installation = ? AND chat = ? AND hash = ? AND after_row < ? AND at >= ? AND guid IS NULL ORDER BY id DESC LIMIT 1)')
      .run(guid, ref.provider, ref.installationId, chat, hashOf(words), row, sentAtMs - CLAIM_MS).changes === 1;
  })();
}

/** When the newest message that nobody saw yet was sent into this chat, before `row` arrived. */
export function openManagedBotLocalchatSendAt({ provider, installationId }: ManagedBotMessengerRef, chat: string, row: number): number | null {
  return database().prepare('SELECT MAX(at) AS at FROM managed_bot_messenger_sends WHERE provider = ? AND installation = ? AND chat = ? AND after_row < ? AND guid IS NULL').get<{ at: number | null }>(provider, installationId, chat, row)?.at ?? null;
}
