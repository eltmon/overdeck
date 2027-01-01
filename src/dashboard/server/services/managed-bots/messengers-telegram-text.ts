/** PAN-8195: an answer in the words and the few kinds of formatting that Telegram has. */
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { closes, type Fence, opensFence } from '../answer-line-breaks.js';
import { splitMessage } from '../google-chat-text.js';

/** No secret goes out, and no name in an answer calls a person. */
export const safeTelegramText = (text: string): string => redactSensitiveText(text).replace(/(^|[^\w`/@])@(?=\w)/g, '$1@\u200b');

/** Telegram counts 4,096 characters after the formatting is read, so parts of 4,000 bytes fit. */
export const splitTelegramText = (markdown: string): readonly string[] => splitMessage(markdown);

const escaped = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** Bold, code and links of one line. Everything else stays as it was written. */
function inline(line: string): string {
  return line.split(/(`[^`\n]+`)/).map((piece, index) => {
    if (index % 2 === 1) return `<code>${escaped(piece.slice(1, -1))}</code>`;
    return escaped(piece)
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)"]+)\)/g, '<a href="$2">$1</a>')
      .replace(/\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g, '<b>$1</b>');
  }).join('');
}

/** The few kinds of formatting that Telegram has, from the Markdown of an answer. */
export function telegramHtml(markdown: string): string {
  const out: string[] = [];
  let fence: Fence | null = null;
  let code: string[] = [];
  const endCode = (): void => {
    out.push(`<pre>${escaped(code.join('\n'))}</pre>`);
    code = [];
    fence = null;
  };
  for (const line of markdown.split('\n')) {
    if (fence !== null) {
      if (closes(line, fence)) endCode();
      else code.push(line);
      continue;
    }
    fence = opensFence(line);
    if (fence !== null) continue;
    const heading = /^ {0,3}#{1,6}\s+(.+?)\s*#*$/.exec(line);
    out.push(heading ? `<b>${escaped(heading[1]!.replace(/\*\*/g, ''))}</b>` : inline(line.replace(/^(\s*)[-*+] (?=\S)/, '$1• ')));
  }
  if (fence !== null) endCode();
  return out.join('\n');
}
