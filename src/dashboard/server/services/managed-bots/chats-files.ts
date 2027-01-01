/**
 * PAN-8188: the files people put into a chat with a managed bot, in `<OVERDECK_HOME>/managed-bot-files/<chat>/<file>`.
 *
 * They belong to the chat, so they stay when the conversation behind it is replaced. A bot never reads this folder
 * (`OVERDECK_HOME_SECRET_ENTRIES`): when a message goes to its session, the files are copied into the attachment folder of
 * that session, the one folder with files of people that it may read. The checks and limits are the composer's. A
 * file that nobody sends within a day is deleted, unless it still waits to go to a thread (`routes-reply.ts`). Nothing here opens, runs or logs a file.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { MANAGED_BOT_CHAT_FILE_NAME_MAX, type ManagedBotChatFile, type ManagedBotPrincipal } from '@overdeck/contracts';

import { dropLooseManagedBotChatFiles, dropManagedBotChatFile, getManagedBotChatFile, insertManagedBotChatFile } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { listOpenManagedBotRouteFiles } from '../../../../lib/overdeck/managed-bot-route-deliveries.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

const LOOSE_KEPT_MS = 24 * 3_600_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** `<chat>` and `<file>` are ids made here, never a name somebody chose. */
const pathOf = (chatId: string, id: string): string => join(getOverdeckHome(), 'managed-bot-files', chatId, id);

export interface NewManagedBotChatFile {
  readonly name: unknown;
  readonly type: unknown;
  readonly contentBase64: unknown;
}

/** Keeps the file, or says in one sentence why not. */
export async function keepManagedBotChatFile(chatId: string, owner: Pick<ManagedBotPrincipal, 'kind' | 'id'>, input: NewManagedBotChatFile, nowMs: number): Promise<{ file: ManagedBotChatFile } | { error: string }> {
  const { name, type, contentBase64 } = input;
  // The name is shown to everybody in the chat and to the bot, so it stays one line.
  if (typeof name !== 'string' || name.trim() === '' || name.length > MANAGED_BOT_CHAT_FILE_NAME_MAX || /[\p{Cc}\p{Cf}/\\]/u.test(name)) return { error: `A file needs a name of 1 to ${MANAGED_BOT_CHAT_FILE_NAME_MAX} plain characters.` };
  if (typeof type !== 'string' || typeof contentBase64 !== 'string' || !BASE64.test(contentBase64)) return { error: 'A file needs a type and its content.' };
  // Loaded when used: the message door brings in the whole delivery path.
  const { MAX_UPLOAD_BYTES, validateUploadPayload } = await import('../../../../lib/overdeck/conversation-message.js');
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length > MAX_UPLOAD_BYTES) return { error: `A file can have at most ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.` };
  const refused = validateUploadPayload(name, type || 'application/octet-stream', bytes);
  if (refused) return { error: refused.error };

  for (const loose of dropLooseManagedBotChatFiles(nowMs - LOOSE_KEPT_MS, listOpenManagedBotRouteFiles())) await rm(pathOf(loose.chatId, loose.id), { force: true }).catch(() => undefined);
  const file = { id: `mbf_${randomBytes(16).toString('hex')}`, name, size: bytes.length };
  await mkdir(join(getOverdeckHome(), 'managed-bot-files', chatId), { recursive: true, mode: 0o700 });
  await writeFile(pathOf(chatId, file.id), bytes, { mode: 0o600 });
  insertManagedBotChatFile({ ...file, chatId, type: type || 'application/octet-stream' }, owner, nowMs);
  return { file };
}

/** Deletes a file that is in no message. */
export async function forgetManagedBotChatFile(id: string): Promise<void> {
  const file = getManagedBotChatFile(id);
  if (file && dropManagedBotChatFile(id)) await rm(pathOf(file.chatId, id), { force: true });
}

/** Takes files of a chat or a room off the disk, for a deletion (`rooms-delete.ts`): these, or the whole folder. Their rows are for the caller. */
export async function eraseManagedBotChatFiles(chatId: string, ids?: readonly string[]): Promise<void> {
  if (ids === undefined) await rm(join(getOverdeckHome(), 'managed-bot-files', chatId), { recursive: true, force: true });
  else await Promise.all(ids.map((id) => rm(pathOf(chatId, id), { force: true })));
}

export async function readManagedBotChatFile(id: string): Promise<{ name: string; type: string; bytes: Buffer } | null> {
  const file = getManagedBotChatFile(id);
  const bytes = file && await readFile(pathOf(file.chatId, file.id)).catch(() => null);
  return file && bytes ? { name: file.name, type: file.type, bytes } : null;
}

/** Copies the files of a message to where the session of `conversation` can read them. The lines go below the message. */
export async function placeManagedBotChatFiles(conversation: string, files: readonly ManagedBotChatFile[]): Promise<string> {
  if (files.length === 0) return '';
  const [{ storeAttachmentUpload }, { decodeDoorResponse }] = await Promise.all([
    import('../../../../lib/overdeck/conversation-message.js'),
    import('../../../../lib/overdeck/scheduled-message-delivery.js'),
  ]);
  const lines: string[] = [];
  for (const { id, name } of files) {
    const file = await readManagedBotChatFile(id);
    const { path } = file ? decodeDoorResponse(await storeAttachmentUpload(conversation, file.name, file.bytes, file.type)).body as { path?: unknown } : { path: undefined };
    lines.push(typeof path === 'string' ? `@${path}` : `(The file ${name} could not be read.)`);
  }
  return `\n\n${lines.join('\n')}`;
}
