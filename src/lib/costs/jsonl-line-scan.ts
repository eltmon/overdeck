/**
 * Bounded JSONL Line Scanner
 *
 * Scans an append-only JSONL file with memory bounded by one chunk and one
 * line. A mature cost log (`~/.overdeck/costs/events.jsonl`) can exceed
 * hundreds of megabytes, and `readFileSync` + `split('\n')` both retains the
 * whole file as a string and risks V8's 512 MiB (0x1fffffe8 character)
 * string cap, which throws "Cannot create a string longer than
 * 0x1fffffe8 characters" past roughly 536,870,888 bytes (PAN-6090). This
 * scanner never materializes more than one chunk plus one carried-over
 * partial line, however large the file is.
 */

import { closeSync, existsSync, openSync, readSync } from 'node:fs';

export const JSONL_SCAN_CHUNK_BYTES = 64 * 1024;

export type JsonlLineVisitor = (line: string, lineNumber: number, endOffset: number) => boolean | void;

export interface JsonlScanResult {
  lineCount: number;
  byteOffset: number;
  lastLine: string | null;
}

export interface JsonlScanOptions {
  startOffset?: number;
  startLine?: number;
  includeTrailingLine?: boolean;
  visitor?: JsonlLineVisitor;
  /** Read size; tests lower it to exercise chunk boundaries. Default 64 KiB. */
  chunkBytes?: number;
}

export function scanJsonlLinesSync(path: string, options: JsonlScanOptions = {}): JsonlScanResult {
  const startOffset = Math.max(0, options.startOffset ?? 0);
  const startLine = Math.max(0, options.startLine ?? 0);
  if (!existsSync(path)) {
    return { lineCount: startLine, byteOffset: startOffset, lastLine: null };
  }

  const chunkBytes = Math.max(1, options.chunkBytes ?? JSONL_SCAN_CHUNK_BYTES);
  // Allocate before opening: an oversized chunkBytes throws here, and doing
  // it first means that throw never leaves the fd open.
  const readBuffer = Buffer.allocUnsafe(chunkBytes);
  const fd = openSync(path, 'r');
  let carry = Buffer.alloc(0);
  let carryOffset = startOffset;
  let position = startOffset;
  let lineCount = startLine;
  let byteOffset = startOffset;
  let lastLine: string | null = null;
  let stopped = false;

  const visit = (lineBuffer: Buffer, endOffset: number): void => {
    byteOffset = endOffset;
    const line = lineBuffer.toString('utf8');
    if (!line.trim()) return;

    const lineNumber = lineCount;
    lineCount += 1;
    lastLine = line;
    if (options.visitor?.(line, lineNumber, endOffset) === false) stopped = true;
  };

  try {
    while (!stopped) {
      const bytesRead = readSync(fd, readBuffer, 0, readBuffer.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;

      const chunk = readBuffer.subarray(0, bytesRead);
      const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      let lineStart = 0;
      for (let newline = data.indexOf(0x0a, lineStart); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
        visit(data.subarray(lineStart, newline), carryOffset + newline + 1);
        lineStart = newline + 1;
        if (stopped) break;
      }

      if (stopped) break;
      carry = Buffer.from(data.subarray(lineStart));
      carryOffset += lineStart;
    }

    if (!stopped && options.includeTrailingLine && carry.length > 0) {
      visit(carry, carryOffset + carry.length);
    }
  } finally {
    closeSync(fd);
  }

  return { lineCount, byteOffset, lastLine };
}
