/**
 * PAN-8196: what Overdeck reads from Messages on a Mac: its database `~/Library/Messages/chat.db` and the folder with its files. See
 * docs/managed-bots/localchat.md.
 *
 * macOS gives no other way to read messages. It asks the user for Full Disk Access first, and without that the file cannot be opened.
 * Overdeck opens it for reading only, for each look anew, so that it notices when the permission was taken back. Apple does not
 * document the tables.
 *
 * `heads` names new messages and their chats without a word of them. Words are read one message at a time, and only the caller knows
 * of which chats it may ask.
 */
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { CHAT_FILE_LIMITS, chatFileRef, type ChatFileRef } from '@overdeck/contracts';

import { openDatabase, type SqliteDatabase } from '../../../../lib/database/driver.js';
import { ChatFileTryLater } from '../chat-files.js';
import { MessengerError } from './messengers-door.js';

/** Messages counts from the year 2001. */
const EPOCH_MS = Date.UTC(2001, 0, 1);
const HEADS_MAX = 200;
const GROUP_STYLE = 43;
const LOADED = 5;

export interface MessagesHead {
  readonly row: number;
  readonly guid: string;
  readonly sentAtMs: number;
  /** The account of this Mac wrote it: Overdeck, or the user on any of their devices. */
  readonly isOwn: boolean;
  /** Null for a moment, while Messages stores it. */
  readonly chat: string | null;
}

export interface MessagesContent {
  readonly text: string;
  readonly service: string;
  /** Null when it is an own one. */
  readonly sender: string | null;
  /** The first message of the thread that it replies in. */
  readonly repliesTo: string | null;
  /** A reaction, or somebody who came or left. */
  readonly isNotice: boolean;
  readonly files: readonly ChatFileRef[];
}

export interface MessagesChat {
  readonly label: string;
  readonly isDirect: boolean;
  /** The addresses of the others, sorted. */
  readonly members: readonly string[];
}

export interface MessagesDb {
  newestRow(): number;
  heads(afterRow: number): readonly MessagesHead[];
  /** Messages of this account in `chat` after `row`. */
  ownAfter(chat: string, row: number): readonly MessagesHead[];
  content(row: number): MessagesContent | null;
  /** The words of a message, when it is in this chat. */
  quoted(chat: string, guid: string): { readonly text: string; readonly sender: string | null } | null;
  chat(chat: string): MessagesChat | null;
  /** The addresses at which this account is reached. */
  ownAddresses(): readonly string[];
  file(chats: readonly string[], ref: string): { readonly path: string; readonly isLoaded: boolean } | null;
}

/**
 * The words of a message that Messages stores only as an archived `NSAttributedString`: after the name of the class and a `+` comes the
 * length, in one byte or behind a mark of its size, and then the text.
 */
export function readAttributedBody(body: Uint8Array): string | null {
  const bytes = Buffer.from(body);
  const name = bytes.indexOf('NSString');
  const plus = name < 0 ? -1 : bytes.indexOf(0x2b, name + 8);
  if (plus < 0 || plus > name + 16) return null;
  const mark = bytes[plus + 1];
  const size = mark === 0x81 ? 2 : mark === 0x82 ? 4 : 0;
  const from = plus + 2 + size;
  if (mark === undefined || from > bytes.length) return null;
  const length = size === 0 ? mark : bytes.readUIntLE(plus + 2, size);
  return from + length > bytes.length ? null : bytes.toString('utf8', from, from + length);
}

interface HeadRow { row: number; guid: string; at: number; own: number; chat: string | null }
interface ContentRow { text: string | null; body: Uint8Array | null; service: string | null; sender: string | null; origin: string | null; kind: number; item: number }

const HEAD = 'SELECT m.ROWID AS row, m.guid, m.date / 1000000 AS at, m.is_from_me AS own, c.guid AS chat FROM message m';
const headOf = ({ row, guid, at, own, chat }: HeadRow): MessagesHead => ({ row, guid, sentAtMs: at + EPOCH_MS, isOwn: own === 1, chat });
/** A sign stands where a file is. */
const wordsOf = (text: string | null, body: Uint8Array | null): string => (text ?? (body === null ? null : readAttributedBody(body)) ?? '').replace(/\ufffc/g, '').trim();
const addressOf = (login: string | null): string => (login ?? '').replace(/^[EP]:/, '').trim();

function readerOf(db: SqliteDatabase): MessagesDb {
  return {
    newestRow: () => db.prepare('SELECT COALESCE(MAX(ROWID), 0) AS row FROM message').get<{ row: number }>()!.row,
    heads: (afterRow) => db.prepare(`${HEAD} LEFT JOIN chat_message_join j ON j.message_id = m.ROWID LEFT JOIN chat c ON c.ROWID = j.chat_id WHERE m.ROWID > ? ORDER BY m.ROWID LIMIT ${HEADS_MAX}`).all<HeadRow>(afterRow).map(headOf),
    ownAfter: (chat, row) => db.prepare(`${HEAD} JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id WHERE m.ROWID > ? AND m.is_from_me = 1 AND c.guid = ? ORDER BY m.ROWID LIMIT ${HEADS_MAX}`).all<HeadRow>(row, chat).map(headOf),
    content(row) {
      const found = db.prepare('SELECT m.text, m.attributedBody AS body, m.service, h.id AS sender, m.thread_originator_guid AS origin, COALESCE(m.associated_message_type, 0) AS kind, COALESCE(m.item_type, 0) AS item FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE m.ROWID = ?').get<ContentRow>(row);
      if (!found) return null;
      const files = db.prepare('SELECT a.guid, a.transfer_name AS name, a.mime_type AS type, a.total_bytes AS size FROM attachment a JOIN message_attachment_join j ON j.attachment_id = a.ROWID WHERE j.message_id = ? ORDER BY a.ROWID').all<{ guid: string; name: string | null; type: string | null; size: number | null }>(row);
      return {
        text: wordsOf(found.text, found.body), service: found.service ?? '', sender: found.sender, repliesTo: found.origin, isNotice: found.kind !== 0 || found.item !== 0,
        files: files.map(({ guid, ...file }) => chatFileRef({ ...file, ref: guid })),
      };
    },
    quoted(chat, guid) {
      const found = db.prepare('SELECT m.text, m.attributedBody AS body, h.id AS sender FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE m.guid = ? AND c.guid = ?').get<Pick<ContentRow, 'text' | 'body' | 'sender'>>(guid, chat);
      return found ? { text: wordsOf(found.text, found.body), sender: found.sender } : null;
    },
    chat(chat) {
      const found = db.prepare('SELECT ROWID AS id, style, display_name AS name FROM chat WHERE guid = ?').get<{ id: number; style: number; name: string | null }>(chat);
      if (!found) return null;
      const members = db.prepare('SELECT DISTINCT h.id FROM handle h JOIN chat_handle_join j ON j.handle_id = h.ROWID WHERE j.chat_id = ? ORDER BY h.id').all<{ id: string }>(found.id).map(({ id }) => id);
      const isDirect = found.style !== GROUP_STYLE;
      return { isDirect, members, label: isDirect ? 'Direct message' : found.name?.replace(/\s+/g, ' ').trim().slice(0, 100) || 'Group' };
    },
    ownAddresses: () => [...new Set(db.prepare('SELECT DISTINCT account_login AS login FROM chat UNION SELECT DISTINCT last_addressed_handle FROM chat').all<{ login: string | null }>().map(({ login }) => addressOf(login)).filter(Boolean))],
    file(chats, ref) {
      const found = db.prepare(`SELECT a.filename AS path, a.transfer_state AS state FROM attachment a JOIN message_attachment_join aj ON aj.attachment_id = a.ROWID JOIN chat_message_join cj ON cj.message_id = aj.message_id JOIN chat c ON c.ROWID = cj.chat_id WHERE a.guid = ? AND c.guid IN (${chats.map(() => '?').join(', ')})`).get<{ path: string | null; state: number }>(ref, ...chats);
      return found?.path ? { path: found.path, isLoaded: found.state === LOADED } : null;
    },
  };
}

/** Looks into the database once. Rejects with `missing-permission` when macOS does not let Overdeck read it. */
export function withMessagesDb<T>(folder: string, look: (db: MessagesDb) => T): T {
  let db: SqliteDatabase | null = null;
  try {
    db = openDatabase(join(folder, 'chat.db'), { readOnly: true });
    return look(readerOf(db));
  } catch (error) {
    if (error instanceof MessengerError) throw error;
    // No cause: an error of a database can have a part of what it holds.
    if (/unable to open|authorization denied|not permitted|not authorized/i.test((error as Error).message)) throw new MessengerError('missing-permission', 'Overdeck may not read Messages. On this Mac, open System Settings, then Privacy & Security, then Full Disk Access, and switch it on for the app that runs Overdeck. Then start Overdeck again.');
    throw new MessengerError('offline', 'The database of Messages could not be read');
  } finally {
    db?.close();
  }
}

/** The bytes of a file that a message brought. Only a plain file in the folder of Messages counts, wherever a link points. */
export async function readMessagesFile(folder: string, home: string, { path, isLoaded }: { readonly path: string; readonly isLoaded: boolean }): Promise<{ readonly bytes: Buffer } | { readonly why: 'not_loaded' | 'too_big' }> {
  if (!isLoaded) throw new ChatFileTryLater(null);
  const root = await realpath(join(folder, 'Attachments'));
  const real = await realpath(path.replace(/^~(?=\/)/, home)).catch(() => null);
  if (real === null || !real.startsWith(root + sep)) return { why: 'not_loaded' };
  const file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return { why: 'not_loaded' };
    return stat.size > CHAT_FILE_LIMITS.fileBytes ? { why: 'too_big' } : { bytes: await file.readFile() };
  } finally {
    await file.close();
  }
}
