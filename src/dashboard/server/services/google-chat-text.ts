/**
 * Text for Google Chat (PAN-7718 WI-3, D-9). Pure functions.
 *
 * `safeGoogleChatText` hides secrets and breaks what notifies people. `splitMessage` cuts an answer
 * into parts that Google accepts: Google documents 32,000 bytes in one place and 4 KB for plain text
 * in another, and the smaller limit is safe in both. A part ends at an empty line, else at a line end,
 * else at a space, else between two characters, whichever comes first in its second half: a cut in the
 * first half would waste parts, and there are only five. A fenced code block that is cut is closed, and
 * opened again in the next part with its language.
 *
 * `labelOf` makes the label of a button, which the Worker takes only as one short line.
 */
import { INTEGRATION_CHAT_LIMITS } from '@overdeck/contracts';

import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import { toWellFormedText } from '../../../lib/well-formed-text.js';
import { CUT_NOTE } from './delegation-conversations.js';

/** The most UTF-8 bytes one part holds. #7721 checks whether Google takes more. */
export const PART_MAX_BYTES = 4_000;
export const PARTS_MAX = 5;
/** The language of a code block is cut to this when the block is opened again. */
const INFO_MAX_CHARS = 100;

/** An answer that shows no secret and notifies nobody: Google reads `<users/…>` and `<chat-…>` as mentions. */
export function safeGoogleChatText(text: string): string {
  return redactSensitiveText(text).replace(/<(?=\/?chat-|users\/)/gi, '<\u200b');
}

/** One line of at most as many characters as the Worker takes; empty when nothing of the label is left. */
export function labelOf(label: string): string {
  // eslint-disable-next-line no-control-regex -- a label must not carry control characters
  const line = label.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  // Cut without half of a character at the end.
  return toWellFormedText(line.slice(0, INTEGRATION_CHAT_LIMITS.labelChars).replace(/[\uD800-\uDBFF]$/, ''));
}

interface Fence {
  readonly marker: string;
  readonly info: string;
}

/** A line that opens a fenced code block, alone or as a list item's first content. */
const FENCE_OPEN = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*(`{3,100}|~{3,100})(.*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

function closes(line: string, fence: Fence): boolean {
  const marker = FENCE_CLOSE.exec(line)?.[1];
  return marker !== undefined && marker[0] === fence.marker[0] && marker.length >= fence.marker.length;
}

/** The code block that is still open after `text`. */
function openFenceAfter(text: string): Fence | null {
  let fence: Fence | null = null;
  for (const line of text.split('\n')) {
    if (fence !== null) {
      if (closes(line, fence)) fence = null;
      continue;
    }
    const [, marker, info = ''] = FENCE_OPEN.exec(line) ?? [];
    // A backtick after the marker makes it inline code.
    if (marker !== undefined && !(marker[0] === '`' && info.includes('`'))) fence = { marker, info: info.trim().slice(0, INFO_MAX_CHARS) };
  }
  return fence;
}

function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** How many characters of `text` fit in `maxBytes`, never half of a surrogate pair. */
function fitting(text: string, maxBytes: number): number {
  let bytes = 0;
  let at = 0;
  for (const character of text) {
    bytes += bytesOf(character);
    if (bytes > maxBytes) break;
    at += character.length;
  }
  return at;
}

/** Where to cut `text`: the part ends before `end`, and the next one starts at `next`. */
function cutIn(text: string, maxBytes: number): { readonly end: number; readonly next: number } {
  const limit = fitting(text, maxBytes);
  for (const separator of ['\n\n', '\n', ' ']) {
    const end = text.lastIndexOf(separator, limit);
    if (end >= limit / 2) return { end, next: end + separator.length };
  }
  return { end: limit, next: limit };
}

/** The parts to post, in order. What five parts cannot hold is left out, and the last one says where it is. */
export function splitMessage(text: string): string[] {
  const parts: string[] = [];
  let rest = text.replaceAll('\r\n', '\n').trim();
  let open: Fence | null = null;
  while (rest !== '') {
    const [first = ''] = rest.split('\n', 1);
    if (open !== null && closes(first, open)) {
      open = null;
      rest = rest.slice(first.length + 1);
      continue;
    }
    const opening: string = open === null ? '' : `${open.marker}${open.info}\n`;
    if (bytesOf(opening + rest) <= PART_MAX_BYTES) return [...parts, opening + rest];
    const last = parts.length === PARTS_MAX - 1;
    const note = last ? CUT_NOTE : '';
    let room = PART_MAX_BYTES - bytesOf(opening + note);
    for (;;) {
      const { end, next } = cutIn(rest, room);
      const body = opening + rest.slice(0, end);
      open = openFenceAfter(body);
      const part = `${body}${open === null ? '' : `\n${open.marker}`}${note}`;
      const over = bytesOf(part) - PART_MAX_BYTES;
      if (over > 0) {
        // The end of a code block that opened in this part needs room too.
        room -= over;
        continue;
      }
      if (part.trim() !== '') parts.push(part);
      rest = rest.slice(next);
      break;
    }
    if (last) return parts;
  }
  return parts;
}
