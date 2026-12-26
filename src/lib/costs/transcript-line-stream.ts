/**
 * Async streaming complete-line reader for Claude transcripts (PAN-6212 WI-2).
 *
 * `readFileSync` + `.split('\n')` retains the whole file as one string and
 * risks V8's string cap (buffer.constants.MAX_STRING_LENGTH, roughly
 * 536,870,888 bytes), which throws for the largest transcripts. This reader
 * streams a file in bounded chunks via fs.createReadStream and splits on raw
 * `\n` bytes itself (not readline, which buffers unbounded internal state),
 * so memory stays bounded by one chunk plus one carried-over partial line —
 * and an oversized line is skipped without ever being held in memory.
 */

import { createReadStream } from 'node:fs';
import { constants as bufferConstants } from 'node:buffer';

export const TRANSCRIPT_STREAM_CHUNK_BYTES = 1024 * 1024;

export interface CompleteLineStreamResult {
  /** Byte offset just after the last '\n' consumed (startOffset if none). */
  endOffset: number;
  /** Bytes after the last '\n' within the read range; > 0 means a trailing partial line was left unread. */
  trailingBytes: number;
  /** Complete lines passed to onLine (blank lines excluded). */
  lines: number;
  /** Lines skipped because their byte length exceeded maxLineBytes. */
  oversizedLines: number;
}

export interface StreamCompleteLinesOptions {
  startOffset?: number;
  endExclusive?: number;
  chunkBytes?: number;
  maxLineBytes?: number;
}

/**
 * Every line from `startOffset` to the end, the last one also without its newline (PAN-7161). For a
 * one-time read of a transcript; an incremental reader wants `streamCompleteLines`.
 */
export async function streamAllLines(
  path: string,
  onLine: (line: string) => void | Promise<void>,
  startOffset = 0,
): Promise<void> {
  const { endOffset, trailingBytes } = await streamCompleteLines(path, (line) => onLine(line), { startOffset });
  if (trailingBytes === 0) return;
  let tail = '';
  for await (const chunk of createReadStream(path, { start: endOffset, end: endOffset + trailingBytes - 1, encoding: 'utf8' })) tail += chunk;
  // A writer may have finished this line and started another in the meantime.
  const line = tail.split('\n', 1)[0]!;
  if (line.trim() !== '') await onLine(line);
}

export async function streamCompleteLines(
  path: string,
  onLine: (line: string, endOffset: number, startOffset: number) => void | Promise<void>,
  options: StreamCompleteLinesOptions = {},
): Promise<CompleteLineStreamResult> {
  const startOffset = options.startOffset ?? 0;
  const endExclusive = options.endExclusive;

  if (endExclusive !== undefined && endExclusive <= startOffset) {
    return { endOffset: startOffset, trailingBytes: 0, lines: 0, oversizedLines: 0 };
  }

  const maxLineBytes = options.maxLineBytes ?? bufferConstants.MAX_STRING_LENGTH;
  const chunkBytes = options.chunkBytes ?? TRANSCRIPT_STREAM_CHUNK_BYTES;

  const stream = createReadStream(path, {
    start: startOffset,
    end: endExclusive !== undefined ? endExclusive - 1 : undefined,
    highWaterMark: chunkBytes,
  });

  // Carried-over bytes of the unterminated line at the end of the previous
  // chunk. `parts` is dropped (but `partsBytes` keeps counting) once the
  // line has grown past maxLineBytes, so an oversized line never grows the
  // carry buffer.
  let parts: Buffer[] = [];
  let partsBytes = 0;
  let partsOversized = false;

  let position = startOffset;
  let endOffset = startOffset;
  let lines = 0;
  let oversizedLines = 0;

  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0;
    for (let newline = chunk.indexOf(0x0a, from); newline !== -1; newline = chunk.indexOf(0x0a, from)) {
      const segmentBytes = newline - from;
      const totalBytes = partsBytes + segmentBytes;
      const absoluteEndOffset = position + newline + 1;

      if (partsOversized || totalBytes > maxLineBytes) {
        oversizedLines++;
      } else {
        const segment = chunk.subarray(from, newline);
        const lineBuffer = parts.length > 0 ? Buffer.concat([...parts, segment]) : segment;
        const line = lineBuffer.toString('utf8');
        if (line.trim() !== '') {
          lines++;
          await onLine(line, absoluteEndOffset, absoluteEndOffset - 1 - totalBytes);
        }
      }

      endOffset = absoluteEndOffset;
      parts = [];
      partsBytes = 0;
      partsOversized = false;
      from = newline + 1;
    }

    if (from < chunk.length) {
      const remainder = chunk.subarray(from);
      partsBytes += remainder.length;
      if (partsOversized || partsBytes > maxLineBytes) {
        partsOversized = true;
        parts = [];
      } else {
        parts.push(Buffer.from(remainder));
      }
    }

    position += chunk.length;
  }

  return { endOffset, trailingBytes: partsBytes, lines, oversizedLines };
}
