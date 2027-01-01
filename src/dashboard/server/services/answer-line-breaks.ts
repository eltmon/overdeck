/**
 * The single line breaks of an answer, kept in a chat service (PAN-8221). Pure functions.
 *
 * Answers leave as Markdown, where one `\n` inside a paragraph is only a space. `keepLineBreaks` writes
 * a kept break as two spaces before the `\n`, which is CommonMark's hard break: a service that does not
 * know it shows nothing odd. The callers are the last door to each service (Google Chat, Slack and
 * Linear), so the stored and shown texts stay as they are.
 *
 * A *run* is a prose line, or the first line of a list item, plus the prose lines directly below it. All
 * breaks of a run stay unless the whole run is hard-wrapped, and in doubt the break stays (see
 * `isHardWrapped`). Code, tables, headings, rules and empty lines are no prose and never changed.
 *
 * The reading of a fenced code block is here too, so that `google-chat-text.ts` cuts an answer by the
 * same one.
 */

export interface Fence {
  readonly marker: string;
  readonly info: string;
}

/** A line that opens a fenced code block, alone or as a list item's first content. */
const FENCE_OPEN = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*(`{3,100}|~{3,100})(.*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

/** The code block that `line` opens, else null. */
export function opensFence(line: string): Fence | null {
  const [, marker, info = ''] = FENCE_OPEN.exec(line) ?? [];
  // A backtick after the marker makes it inline code.
  if (marker === undefined || (marker[0] === '`' && info.includes('`'))) return null;
  return { marker, info: info.trim() };
}

export function closes(line: string, fence: Fence): boolean {
  const marker = FENCE_CLOSE.exec(line)?.[1];
  return marker !== undefined && marker[0] === fence.marker[0] && marker.length >= fence.marker.length;
}

/** The longest line that a paragraph wrapped at a fixed width has. */
const WRAP_MAX_CHARS = 120;
/** Every line of a wrapped paragraph but the last is at least this long. */
const WRAP_MIN_CHARS = 60;
const SENTENCE_END = /[.!?:;]["'”’»)\]}*_`]*$/;

const QUOTE_MARK = /^ {0,3}> ?/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** The line under a title. */
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
/** The line between the head and the rows of a table. It holds at least one `|`. */
const TABLE_DIVIDER = /^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?)?[ \t]*$/;
/** The first line of a list item; the number of an ordered one is captured. */
const LIST_ITEM = /^\s*(?:[-*+]|(\d{1,9})[.)])[ \t]+\S/;
const INDENTED_CODE = /^(?: {4}|\t)/;

/** A line without its `>` marks, at most `max` of them. */
function unquote(line: string, max = Number.POSITIVE_INFINITY): { readonly depth: number; readonly text: string } {
  let depth = 0;
  let text = line;
  while (depth < max) {
    const mark = QUOTE_MARK.exec(text);
    if (mark === null) break;
    text = text.slice(mark[0].length);
    depth += 1;
  }
  return { depth, text };
}

interface Run {
  readonly depth: number;
  readonly inList: boolean;
  /** The index of each line, and its text without `>` marks, trimmed. */
  readonly lines: { readonly at: number; readonly text: string }[];
}

/**
 * Whether the breaks of a run come from a fixed width: no line is very long, every line but the last is
 * long and had no room for the next word, and not each of them ends a sentence.
 */
function isHardWrapped({ lines }: Run): boolean {
  const longest = Math.max(...lines.map(({ text }) => text.length));
  if (longest > WRAP_MAX_CHARS) return false;
  let endsInSentence = true;
  for (let index = 0; index < lines.length - 1; index += 1) {
    const { text } = lines[index]!;
    const [nextWord = ''] = lines[index + 1]!.text.split(/\s+/, 1);
    if (text.length < WRAP_MIN_CHARS || text.length + 1 + nextWord.length <= longest) return false;
    if (!SENTENCE_END.test(text)) endsInSentence = false;
  }
  return !endsInSentence;
}

/** The indexes of the lines whose break must stay, from the top. */
function breaksOf(lines: readonly string[]): number[] {
  const breaks: number[] = [];
  let run: Run | null = null;
  let fence: (Fence & { readonly depth: number }) | null = null;
  /** The quote depth of the table that the lines are in. */
  let table: number | null = null;

  const end = (): void => {
    if (run !== null && run.lines.length > 1 && !isHardWrapped(run)) breaks.push(...run.lines.slice(0, -1).map(({ at }) => at));
    run = null;
  };

  for (const [at, line] of lines.entries()) {
    if (fence !== null) {
      const inside = unquote(line, fence.depth);
      if (inside.depth === fence.depth) {
        if (closes(inside.text, fence)) fence = null;
        continue;
      }
      // The quote that held the code block has ended.
      fence = null;
    }
    const { depth, text } = unquote(line);
    if (text.trim() === '') {
      end();
      table = null;
      continue;
    }
    // A deeper quote starts a block of its own; a line with fewer marks goes on with the paragraph.
    if (run !== null && depth > run.depth) end();
    const opened = opensFence(text);
    if (opened !== null) {
      end();
      table = null;
      fence = { ...opened, depth };
      continue;
    }
    const item = LIST_ITEM.exec(text);
    const isBlock = HEADING.test(text) || RULE.test(text);
    if (table !== null) {
      // Every line below the head is a row, until another block starts.
      if (depth === table && !isBlock && item === null) continue;
      table = null;
    }
    if (isBlock || (run !== null && UNDERLINE.test(text))) {
      end();
      continue;
    }
    if (run === null && INDENTED_CODE.test(text)) continue;
    const below = unquote(lines[at + 1] ?? '');
    if (below.depth === depth && below.text.includes('|') && TABLE_DIVIDER.test(below.text)) {
      end();
      table = depth;
      continue;
    }
    // Only a list that starts at 1 interrupts a paragraph: another number is a line of the paragraph.
    const startsItem: boolean = item !== null && (run === null || run.inList || item[1] === undefined || item[1] === '1');
    if (startsItem) end();
    run ??= { depth, inList: startsItem, lines: [] };
    run.lines.push({ at, text: text.trim() });
  }
  end();
  return breaks;
}

/** The Markdown with its single line breaks as hard breaks. At most `maxChars` long when `text` is. */
export function keepLineBreaks(text: string, maxChars = Number.POSITIVE_INFINITY): string {
  const normalized = text.replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  let room = maxChars - normalized.length;
  for (const at of breaksOf(lines)) {
    const line = lines[at]!;
    if (line.endsWith('  ') || line.endsWith('\\')) continue;
    const broken = `${line.trimEnd()}  `;
    const added = broken.length - line.length;
    // No text is cut for a break: from here on the breaks stay plain.
    if (added > room) break;
    room -= added;
    lines[at] = broken;
  }
  return lines.join('\n');
}
