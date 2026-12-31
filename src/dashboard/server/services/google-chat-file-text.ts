/**
 * A text file of an answer as one message in Google Chat (PAN-8250). Google takes no attachment from Overdeck's app,
 * so the message has the file's name and then the whole content in one code block. Pure functions.
 *
 * The content must arrive as it is, because somebody applies it as a patch. So it does not go through
 * `safeGoogleChatText`, `keepLineBreaks` or `splitMessage`, and a file that a message would change is refused: the
 * Worker drops control characters and turns `\r\n` into `\n`, and Google reads `<users/…>` and `<chat-…>` as mentions.
 *
 * A code block always ends its last line. A file that does not says so beside its name.
 */
import { extname } from 'node:path';

import { postedName } from './chat-file-lines.js';

/**
 * The most bytes of one such message as JSON, where a line break, a tab and a quote are two bytes each. The Worker and
 * Google end at 32,000 bytes for the message with everything around it; 31,000 bytes of text were seen to arrive in full
 * (docs/GOOGLE-CHAT-LIVE-CHECK.md, F8).
 */
export const FILE_TEXT_MAX_BYTES = 28_000;
/** What a conversation hears: a file of this size fits, unless it is full of quotes or line breaks. */
export const FILE_TEXT_KB = 25;

/** The kinds that are no text, whatever their bytes are. */
const NOT_TEXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf']);
export const isTextName = (name: string): boolean => !NOT_TEXT.has(extname(name).toLowerCase());

/** Every control character but the tab and the line feed, as in the Worker's `google-chat-call.ts`, and a byte order mark. */
// eslint-disable-next-line no-control-regex -- the Worker drops them
const CHANGED = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ufeff]/;
/** What `safeGoogleChatText` breaks, because it would notify people. */
const MENTION = /<(?:\/?chat-|users\/)/i;

export type FileText = { readonly text: string } | { readonly why: 'service_kind' | 'too_long' | 'not_exact' };

/** The message that brings the file, or why no message can. */
export function googleChatFileText(name: string, bytes: Buffer): FileText {
  if (!isTextName(name)) return { why: 'service_kind' };
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { why: 'service_kind' };
  }
  if (content.includes('\0')) return { why: 'service_kind' };
  if (CHANGED.test(content) || MENTION.test(content)) return { why: 'not_exact' };
  const fence = '`'.repeat(Math.max(3, longestRun(content) + 1));
  const isEnded = content.endsWith('\n');
  const text = `${titleOf(name)}${isEnded ? '' : ' (no line break at the end of the file)'}\n${fence}\n${content}${isEnded ? '' : '\n'}${fence}`;
  return Buffer.byteLength(JSON.stringify(text)) > FILE_TEXT_MAX_BYTES ? { why: 'too_long' } : { text };
}

/** As inline code, where an underscore stays and `notes.md` becomes no link. */
const titleOf = (name: string): string => `\`${/[`<]/.test(name) ? postedName(name) : name}\``;

function longestRun(content: string): number {
  let longest = 0;
  for (const [run] of content.matchAll(/`+/g)) longest = Math.max(longest, run.length);
  return longest;
}
