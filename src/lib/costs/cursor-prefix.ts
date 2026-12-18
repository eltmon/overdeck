/**
 * Prefix check for byte-offset cursors (PAN-6442 review).
 *
 * A cursor records a hash of the bytes just before its byte offset. Before a
 * collector tails a file from the cursor, it hashes the same bytes again: a file
 * rewritten in place on the same inode (for example truncated and regrown past
 * its old size) no longer matches, so it is read from byte 0 and no event before
 * the old offset is lost. A cursor without a hash is never trusted for tailing.
 */
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

import type { FileReconcileState } from './skip-cache.js';

const CURSOR_PREFIX_BYTES = 4096;

/** Hash of the (up to 4 KiB of) bytes before `byteOffset`; null when there are none or the read fails. */
export async function readCursorPrefixHash(path: string, byteOffset: number): Promise<string | null> {
  if (byteOffset <= 0) return null;
  const start = Math.max(0, byteOffset - CURSOR_PREFIX_BYTES);
  const length = byteOffset - start;
  try {
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      if (bytesRead !== length) return null;
      return createHash('sha256').update(buffer).digest('hex').slice(0, 32);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** `startOffset` when the bytes before it still match the cursor's hash, else 0 (read the whole file). */
export async function verifiedTailOffset(path: string, prev: FileReconcileState | null, startOffset: number): Promise<number> {
  if (startOffset <= 0 || !prev?.prefixHash) return 0;
  return (await readCursorPrefixHash(path, startOffset)) === prev.prefixHash ? startOffset : 0;
}
