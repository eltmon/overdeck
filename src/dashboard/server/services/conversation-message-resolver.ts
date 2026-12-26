import { open } from 'node:fs/promises';

import { readClaudeRowsInRange } from './conversation/claude-transcript-reader.js';
import { lineStartAtOrAfter, previousLineStart } from './conversation/line-starts.js';

export interface ConversationMessageLocator {
  messageId: string;
  sequence: number;
  byteOffset: number;
}

/**
 * Resolve a JSONL byte offset to the rendered message locator used by the drawer.
 *
 * Conversation-search chunks store offsets inside the source JSONL line, and a message's `sequence` is
 * the byte offset of its line, so only that line is read and parsed (PAN-7155).
 */
export async function resolveConversationMessageLocator(
  sessionFile: string,
  byteOffset: number,
): Promise<ConversationMessageLocator | null> {
  if (!Number.isInteger(byteOffset) || byteOffset < 0) return null;

  const handle = await open(sessionFile, 'r');
  let start: number;
  let end: number;
  try {
    const { size } = await handle.stat();
    if (byteOffset >= size) return null;
    end = await lineStartAtOrAfter(handle, byteOffset + 1, size);
    start = await previousLineStart(handle, end);
  } finally {
    await handle.close();
  }
  const { messages } = await readClaudeRowsInRange(sessionFile, start, end);
  const message = messages.find((candidate) => candidate.sequence === start);
  return message ? { messageId: message.id, sequence: start, byteOffset } : null;
}
