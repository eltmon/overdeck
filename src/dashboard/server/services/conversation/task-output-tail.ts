/**
 * PAN-6386: the last lines of a background task's output file, cleaned for display —
 * ANSI colour and cursor sequences removed, `\r` progress-bar overwrites collapsed,
 * capped to a small line and byte budget so a chatty gate never grows the event.
 */
import type { FileHandle } from 'node:fs/promises';

export const TASK_OUTPUT_TAIL_LINES = 40;
export const TASK_OUTPUT_TAIL_BYTES = 4096;
const TASK_OUTPUT_READ_BYTES = 16 * 1024;

// CSI (colour, cursor movement), OSC (title-setting) and two-byte escape sequences.
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** Drops leading UTF-8 continuation bytes so a cut buffer decodes from a character start. */
function dropLeadingContinuationBytes(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length && (buf[i]! & 0xc0) === 0x80) i++;
  return buf.subarray(i);
}

/** Keeps at most `maxBytes` bytes of `text`, cut at a `\n` boundary when one leaves room. */
function cutToByteBudget(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;

  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a && buf.length - (i + 1) <= maxBytes) {
      return buf.subarray(i + 1).toString('utf8');
    }
  }
  return dropLeadingContinuationBytes(buf.subarray(buf.length - maxBytes)).toString('utf8');
}

/**
 * Strips ANSI escapes, collapses `\r` carriage-return overwrites to their final state,
 * and drops trailing empty lines. Exported for tests.
 */
export function cleanTaskOutput(raw: string): string {
  const stripped = raw.replace(ANSI_PATTERN, '');
  const lines = stripped.split('\n').map((line) => {
    const withoutTrailingCr = line.endsWith('\r') ? line.slice(0, -1) : line;
    const lastCr = withoutTrailingCr.lastIndexOf('\r');
    return lastCr === -1 ? withoutTrailingCr : withoutTrailingCr.slice(lastCr + 1);
  });
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.join('\n');
}

/**
 * Reads at most the last 16 KiB of a task-output file, cleans it, and keeps at most
 * the last 40 lines and 4096 bytes.
 */
export async function readTaskOutputTail(
  handle: FileHandle,
  size: number,
): Promise<{ tail: string; truncated: boolean }> {
  if (size === 0) return { tail: '', truncated: false };

  const start = Math.max(0, size - TASK_OUTPUT_READ_BYTES);
  const length = size - start;
  const allocated = Buffer.alloc(length);
  // The file can shrink between `stat` and this read (it is being actively
  // written); using the full allocated length regardless would read zero-filled
  // NUL bytes past what the read actually returned.
  const { bytesRead } = await handle.read(allocated, 0, length, start);
  const buffer = allocated.subarray(0, bytesRead);

  let windowed: Buffer = buffer;
  let windowTruncated = false;
  if (start > 0) {
    windowTruncated = true;
    const newlineIndex = buffer.indexOf(0x0a);
    const afterNewline = newlineIndex === -1 ? buffer.subarray(buffer.length) : buffer.subarray(newlineIndex + 1);
    // No newline in the window, or the one newline found is the window's last
    // byte (e.g. one very long line ending exactly at the read boundary):
    // either way there is nothing after it to show, so fall back to the last
    // TASK_OUTPUT_TAIL_BYTES bytes instead of an empty tail.
    windowed = afterNewline.length > 0
      ? afterNewline
      : dropLeadingContinuationBytes(buffer.subarray(Math.max(0, buffer.length - TASK_OUTPUT_TAIL_BYTES)));
  }

  const cleaned = cleanTaskOutput(windowed.toString('utf8'));
  let lines = cleaned.length === 0 ? [] : cleaned.split('\n');

  let linesTruncated = false;
  if (lines.length > TASK_OUTPUT_TAIL_LINES) {
    lines = lines.slice(lines.length - TASK_OUTPUT_TAIL_LINES);
    linesTruncated = true;
  }

  let tail = lines.join('\n');
  const beforeByteCut = tail;
  tail = cutToByteBudget(tail, TASK_OUTPUT_TAIL_BYTES);
  const bytesTruncated = tail !== beforeByteCut;

  return { tail, truncated: windowTruncated || linesTruncated || bytesTruncated };
}
