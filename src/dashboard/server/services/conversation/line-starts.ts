/** Find JSONL line starts by scanning bytes in fixed blocks (PAN-5211, PAN-7155). */
import type { FileHandle } from 'node:fs/promises';

const LINE_SCAN_BLOCK_BYTES = 64 * 1024;

/** The start of the first line that begins at or after `from` (the byte after a `\n`), or `end`. */
export async function lineStartAtOrAfter(handle: FileHandle, from: number, end: number): Promise<number> {
  if (from <= 0) return 0;
  const block = Buffer.alloc(LINE_SCAN_BLOCK_BYTES);
  // A line starts at `from` when the byte before it is a newline.
  for (let offset = from - 1; offset < end; offset += LINE_SCAN_BLOCK_BYTES) {
    const { bytesRead } = await handle.read(block, 0, Math.min(LINE_SCAN_BLOCK_BYTES, end - offset), offset);
    if (bytesRead === 0) break;
    const newline = block.subarray(0, bytesRead).indexOf(10);
    if (newline !== -1) return Math.min(end, offset + newline + 1);
  }
  return end;
}

/** The start of the line that ends just before the line start `lineStart`, scanning back in fixed blocks. */
export async function previousLineStart(handle: FileHandle, lineStart: number): Promise<number> {
  if (lineStart <= 1) return 0;
  const block = Buffer.alloc(LINE_SCAN_BLOCK_BYTES);
  // Byte lineStart - 1 is the newline that ends the previous line; search before it.
  for (let blockEnd = lineStart - 1; blockEnd > 0;) {
    const blockStart = Math.max(0, blockEnd - LINE_SCAN_BLOCK_BYTES);
    const { bytesRead } = await handle.read(block, 0, blockEnd - blockStart, blockStart);
    const newline = block.subarray(0, bytesRead).lastIndexOf(10);
    if (newline !== -1) return blockStart + newline + 1;
    blockEnd = blockStart;
  }
  return 0;
}
