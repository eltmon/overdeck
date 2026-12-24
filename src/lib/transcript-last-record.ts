/**
 * Find the newest record of one kind in a JSONL transcript by reading back from its end (PAN-7155,
 * PAN-7161). The cost follows the distance to that record, not the length of the conversation, and only
 * lines that hold the marker are decoded.
 */
import { open, type FileHandle } from 'node:fs/promises';

const BLOCK_BYTES = 1024 * 1024;
const LINE_READ_BYTES = 64 * 1024;
/** A line longer than this on either side of the marker is skipped. */
const LINE_MAX_REACH_BYTES = 10 * 1024 * 1024;

export interface LastRecord<T> {
  /** Byte offset of the record's line. */
  offset: number;
  value: T;
}

/** The whole line that holds byte `at`, or null when it is too long. */
async function lineAround(handle: FileHandle, at: number, size: number): Promise<{ start: number; text: string } | null> {
  for (let reach = LINE_READ_BYTES; ; reach = Math.min(reach * 2, LINE_MAX_REACH_BYTES)) {
    const from = Math.max(0, at - reach);
    const buf = Buffer.alloc(Math.min(size, at + reach) - from);
    const { bytesRead } = await handle.read(buf, 0, buf.length, from);
    const bytes = buf.subarray(0, bytesRead);
    const before = at === from ? -1 : bytes.lastIndexOf(0x0a, at - from - 1);
    const after = bytes.indexOf(0x0a, at - from);
    if ((before !== -1 || from === 0) && (after !== -1 || from + bytesRead >= size)) {
      return { start: from + before + 1, text: bytes.toString('utf-8', before + 1, after === -1 ? bytesRead : after) };
    }
    if (reach === LINE_MAX_REACH_BYTES) return null;
  }
}

/**
 * The last record before `size` whose line holds `marker` and for which `accept` returns a value.
 * `marker` is matched in the raw line, so include the quotes of a key or value.
 */
export async function findLastRecordIn<T>(
  handle: FileHandle,
  size: number,
  marker: string,
  accept: (record: Record<string, unknown>) => T | null,
): Promise<LastRecord<T> | null> {
  const needle = Buffer.from(marker);
  const overlap = needle.length - 1;
  const block = Buffer.alloc(BLOCK_BYTES + overlap);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - BLOCK_BYTES);
    // Overlap the block read before, so a marker across the edge is found.
    const { bytesRead } = await handle.read(block, 0, Math.min(size, end + overlap) - start, start);
    const bytes = block.subarray(0, bytesRead);
    for (let hit = bytes.lastIndexOf(needle); hit !== -1; hit = hit === 0 ? -1 : bytes.lastIndexOf(needle, hit - 1)) {
      const line = await lineAround(handle, start + hit, size);
      if (!line) continue;
      let record: unknown;
      try {
        record = JSON.parse(line.text);
      } catch {
        continue; // The marker is inside an incomplete or invalid line.
      }
      const value = record !== null && typeof record === 'object' ? accept(record as Record<string, unknown>) : null;
      if (value !== null) return { offset: line.start, value };
    }
    end = start;
  }
  return null;
}

/** {@link findLastRecordIn} over a whole file. */
export async function findLastRecord<T>(
  path: string,
  marker: string,
  accept: (record: Record<string, unknown>) => T | null,
): Promise<LastRecord<T> | null> {
  const handle = await open(path, 'r');
  try {
    return await findLastRecordIn(handle, (await handle.stat()).size, marker, accept);
  } finally {
    await handle.close();
  }
}

export const COMPACT_BOUNDARY_MARKER = '"compact_boundary"';

export function isCompactBoundary(record: Record<string, unknown>): true | null {
  return record['type'] === 'system' && record['subtype'] === 'compact_boundary' ? true : null;
}
