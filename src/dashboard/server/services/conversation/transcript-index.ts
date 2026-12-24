/**
 * The stored index of a Claude transcript (PAN-7161).
 *
 * What needs the whole history of a conversation is read from the file once and kept in `overdeck.db`.
 * Later updates read only the bytes added since, also after a restart. A replaced, shortened or rewritten
 * file, or a new `INDEX_VERSION`, is indexed again from the start. The rows follow from the transcript alone,
 * so they can be deleted at any time.
 *
 * Runs in a worker: one step reads at most `INDEX_STEP_BYTES` and stores how far it came.
 *
 * The outline has one row for each message of the user side and each compaction, with the ids and positions
 * that the parser gives them (`id`, `sequence`).
 */
import { stat } from 'node:fs/promises';
import {
  classifyUserPayloadOrigin,
  skipLeadingAttachmentLines,
  type OriginRecordFields,
} from '../../../../lib/conversation-search/chunker.js';
import { readCursorPrefixHash } from '../../../../lib/costs/cursor-prefix.js';
import { streamCompleteLines } from '../../../../lib/costs/transcript-line-stream.js';
import type { SqliteDatabase } from '../../../../lib/database/driver.js';
import { getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { isBuiltInSlashCommandRecord } from '../../../../lib/transcript-slash-commands.js';
import { renderableUserText } from './message-filters.js';

/** Raise it when the rows of a transcript change, so that every transcript is indexed again. */
export const INDEX_VERSION = 1;
export const INDEX_STEP_BYTES = 64 * 1024 * 1024;
export const OUTLINE_PREVIEW_CHARS = 120;

/** `typed`: a person wrote it, as far as the transcript shows. `injected`: a notice, a reminder, a timer or a command. */
export type OutlineKind = 'typed' | 'injected' | 'compaction';

export interface OutlineRow {
  /** Byte offset of the record: the `sequence` of its message. */
  readonly position: number;
  readonly messageId: string;
  readonly at: string | null;
  readonly kind: OutlineKind;
  readonly preview: string;
}

interface OutlineRecord extends OriginRecordFields {
  type?: unknown;
  subtype?: unknown;
  uuid?: string;
  timestamp?: string;
  isCompactSummary?: unknown;
  scheduledTaskId?: unknown;
  message?: { content?: unknown };
  attachment?: OriginRecordFields & { type?: unknown; commandMode?: unknown; prompt?: unknown };
}

/** The texts of a content value: a string, or its text blocks. */
function textsOf(content: unknown): string[] {
  if (typeof content === 'string') return content.trim() ? [content] : [];
  if (!Array.isArray(content)) return [];
  return (content as Array<{ type?: unknown; text?: unknown } | null>)
    .flatMap((block) => (block?.type === 'text' && typeof block.text === 'string' && block.text ? [block.text] : []));
}

/** The first characters, never ending in half of a character pair. */
function previewOf(text: string): string {
  const start = text.slice(skipLeadingAttachmentLines(text));
  return start.slice(0, OUTLINE_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

/** The outline row of a transcript line, or null when it has none. */
export function outlineRowOf(line: string, position: number): OutlineRow | null {
  // Most lines are answers and tool calls: they are passed over without parsing them.
  if (!line.includes('"user"') && !line.includes('"queued_command"') && !line.includes('"compact_boundary"')) return null;
  let record: OutlineRecord;
  try {
    record = JSON.parse(line) as OutlineRecord;
  } catch {
    return null;
  }
  if (record === null || typeof record !== 'object') return null;
  const at = record.timestamp ?? null;

  if (record.type === 'system' && record.subtype === 'compact_boundary') {
    return { position, messageId: record.uuid ?? `compact-${position}`, at, kind: 'compaction', preview: '' };
  }

  const queued = record.type === 'attachment' && record.attachment?.type === 'queued_command' && record.attachment.commandMode === 'prompt';
  if (!queued && (record.type !== 'user' || !record.message)) return null;
  const raw = textsOf(queued ? record.attachment!.prompt : record.message!.content);
  const slashCommands = queued || record.scheduledTaskId === undefined;
  const text = queued
    ? (raw.length > 0 ? renderableUserText(raw.join('\n')) : null)
    : raw.map((part) => renderableUserText(part, { slashCommands })).filter((part) => part !== null).join('\n') || null;
  if (text === null) return null;

  const injected = record.isCompactSummary === true
    || record.scheduledTaskId !== undefined
    || raw.some(isBuiltInSlashCommandRecord)
    || [record, record.attachment].some((fields) => fields !== undefined
      && classifyUserPayloadOrigin({ text, parentSessionId: null, record: fields }) === 'injected');
  return {
    position,
    messageId: record.uuid ?? `${queued ? 'queued' : 'user'}-${position}`,
    at,
    kind: injected ? 'injected' : 'typed',
    preview: previewOf(text),
  };
}

interface IndexCursor {
  dev: number;
  ino: number;
  byte_offset: number;
  prefix_hash: string | null;
  version: number;
  epoch: number;
}

export interface IndexStep {
  /** Names the rows: it changes when the file is indexed again from the start. Null without a file. */
  readonly transcript: string | null;
  /** False while there is more to read: call again. */
  readonly complete: boolean;
}

/** Reads what was added to `path` since the last step, at most `stepBytes`, and stores its rows. */
export async function updateTranscriptIndex(
  path: string,
  options: { stepBytes?: number; db?: SqliteDatabase } = {},
): Promise<IndexStep> {
  const db = options.db ?? getOverdeckDatabase();
  const stepBytes = options.stepBytes ?? INDEX_STEP_BYTES;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { transcript: null, complete: true };
    throw error;
  }
  const cursor = db.prepare('SELECT dev, ino, byte_offset, prefix_hash, version, epoch FROM transcript_index WHERE path = ?').get(path) as IndexCursor | undefined;
  const continues = cursor !== undefined
    && cursor.version === INDEX_VERSION && cursor.dev === info.dev && cursor.ino === info.ino && cursor.byte_offset <= info.size
    && await readCursorPrefixHash(path, cursor.byte_offset) === cursor.prefix_hash;
  const start = continues ? cursor.byte_offset : 0;
  // Positions of an earlier index mean nothing in a new one, also when the file kept its inode.
  const epoch = continues ? cursor.epoch : Math.max(Date.now(), (cursor?.epoch ?? 0) + 1);
  const transcript = `${info.dev}:${info.ino}:${epoch}`;
  if (continues && start === info.size) return { transcript, complete: true };

  const rows: OutlineRow[] = [];
  const read = (endExclusive: number) => streamCompleteLines(path, (line, _end, position) => {
    const row = outlineRowOf(line, position);
    if (row) rows.push(row);
  }, { startOffset: start, endExclusive });
  // A line longer than a step gets a wider one, only until it fits.
  let end = start;
  let endOffset = start;
  for (let width = stepBytes; endOffset === start && end < info.size; width *= 2) {
    end = Math.min(info.size, start + width);
    ({ endOffset } = await read(end));
  }

  const prefixHash = await readCursorPrefixHash(path, endOffset);
  db.transaction(() => {
    if (!continues) db.prepare('DELETE FROM transcript_outline WHERE path = ?').run(path);
    const insert = db.prepare('INSERT OR REPLACE INTO transcript_outline (path, position, message_id, at, kind, preview) VALUES (?, ?, ?, ?, ?, ?)');
    for (const row of rows) insert.run(path, row.position, row.messageId, row.at, row.kind, row.preview);
    db.prepare('INSERT OR REPLACE INTO transcript_index (path, dev, ino, byte_offset, prefix_hash, version, epoch) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(path, info.dev, info.ino, endOffset, prefixHash, INDEX_VERSION, epoch);
  })();
  // An unfinished last line is read when it is complete.
  return { transcript, complete: end === info.size };
}

/** The outline rows after `after`, oldest first, as far as the transcript was indexed. */
export function listTranscriptOutline(path: string, after = -1, db: SqliteDatabase = getOverdeckDatabase()): OutlineRow[] {
  return db.prepare(
    'SELECT position, message_id AS messageId, at, kind, preview FROM transcript_outline WHERE path = ? AND position > ? ORDER BY position',
  ).all(path, after) as OutlineRow[];
}

export interface TranscriptOutline extends IndexStep {
  readonly rows: OutlineRow[];
}

/** One index step, then the rows after `after`. The worker job behind `GET /api/conversations/:name/outline`. */
export async function transcriptOutlineJob(input: { path: string; after?: number }): Promise<TranscriptOutline> {
  const step = await updateTranscriptIndex(input.path);
  // The rows of a deleted file may still be stored.
  return { ...step, rows: step.transcript === null ? [] : listTranscriptOutline(input.path, input.after) };
}
