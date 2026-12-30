/**
 * The chat view's id of the message a search hit points at, for every harness but
 * Claude Code (PAN-2649). Claude hits go through `conversation-message-resolver.ts`.
 *
 * A hit's `byteOffset` is the start of the message's line plus the number of its
 * text window, so it always lies inside that line. Each parser makes its ids in
 * its own way; this module must give the same id as the parser.
 */
import { open, stat } from 'node:fs/promises';
import type { ChatMessage } from '@overdeck/contracts';

import { readCompleteJsonlLines } from '../../../lib/conversation-search/chunker.js';
import { readHarnessMessages, type HarnessMessage, type OtherTranscriptKind } from '../../../lib/conversation-search/transcript-messages.js';
import { lineStartAtOrAfter, previousLineStart } from './conversation/line-starts.js';

export interface HarnessMessageLocator {
  messageId: string;
  sequence: number;
  byteOffset: number;
}

/** So many characters of two texts must agree before a counted message is taken for the hit's. */
const SAME_TEXT_CHARS = 40;

export async function resolveHarnessMessageLocator(input: {
  kind: OtherTranscriptKind;
  filePath: string;
  byteOffset: number;
  /** The rows the chat view shows. */
  readShownMessages: () => Promise<readonly ChatMessage[]>;
}): Promise<HarnessMessageLocator | null> {
  const { kind, filePath, byteOffset, readShownMessages } = input;
  if (kind === 'kimi-wire-jsonl' || kind === 'acp-jsonl') {
    const shown = await countedMessage(kind, filePath, byteOffset, readShownMessages);
    return shown && { messageId: shown.id, sequence: shown.sequence ?? byteOffset, byteOffset };
  }

  const line = await lineAround(filePath, byteOffset);
  const hit = line && await firstOf(readHarnessMessages(kind, filePath, line.start, line.end));
  if (!hit) return null;
  if (kind === 'codex-rollout-jsonl') {
    // Not looked up in the shown rows: they lack the oldest ones of a long rollout, which the page loads until it has this id.
    return { messageId: `codex-${hit.role === 'user' ? 'user' : 'agent'}-@${line.start}`, sequence: line.start, byteOffset };
  }
  const messageId = await recordedMessageId(filePath, line);
  const shown = (await readShownMessages()).find((message) => message.id === messageId);
  return shown ? { messageId: shown.id, sequence: shown.sequence ?? line.start, byteOffset } : null;
}

interface LineRange {
  start: number;
  end: number;
}

async function lineAround(filePath: string, byteOffset: number): Promise<LineRange | null> {
  const handle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    if (byteOffset >= size) return null;
    const end = await lineStartAtOrAfter(handle, byteOffset + 1, size);
    return { start: await previousLineStart(handle, end), end };
  } finally {
    await handle.close();
  }
}

async function firstOf<T>(items: AsyncIterable<T>): Promise<T | null> {
  for await (const item of items) return item;
  return null;
}

/** The id that the Pi family and Muse write into the record. */
async function recordedMessageId(filePath: string, { start, end }: LineRange): Promise<string | undefined> {
  const line = await firstOf(readCompleteJsonlLines(filePath, start, end));
  if (!line) return undefined;
  const record = JSON.parse(line.bytes.toString('utf8')) as { id?: string; payload?: { event?: { message_id?: string } } };
  return record.payload?.event?.message_id ?? record.id;
}

/**
 * Kimi and ACP rows are numbered together with tool calls and thinking, so the
 * hit is the nth message of its role, and the texts must agree.
 */
async function countedMessage(
  kind: 'kimi-wire-jsonl' | 'acp-jsonl',
  filePath: string,
  byteOffset: number,
  readShownMessages: () => Promise<readonly ChatMessage[]>,
): Promise<ChatMessage | null> {
  // The file is shorter than when it was indexed, so the hit is gone.
  if (byteOffset >= (await stat(filePath)).size) return null;
  const counts = { user: 0, assistant: 0 };
  let hit: HarnessMessage | null = null;
  for await (const message of readHarnessMessages(kind, filePath, 0)) {
    if (message.lineOffset > byteOffset) break;
    counts[message.role] += 1;
    hit = message;
  }
  if (!hit) return null;
  const { role, text } = hit;
  const shown = (await readShownMessages()).filter((message) => message.role === role && message.text.trim())[counts[role] - 1];
  return shown && shown.text.trim().slice(0, SAME_TEXT_CHARS) === text.slice(0, SAME_TEXT_CHARS) ? shown : null;
}
