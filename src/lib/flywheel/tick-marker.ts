/**
 * The tick marker contract (PAN-3964 FR-2, D3).
 *
 * The `pan-flywheel` skill ends every tick by printing one line:
 *
 *   flywheel-tick: tick=3 pick=PAN-3964 phase=watch in-flight=PAN-3964,PAN-3920 needs-you=none
 *
 * The dashboard and the CLI both read the flywheel conversation's transcript
 * and parse the newest marker with `parseTickMarker`. The marker is the only
 * channel from the loop to the page — there is no status endpoint and nothing
 * is stored. `needs-you` is always the last key and takes the rest of the line,
 * so free text may contain spaces and `=`.
 */

import { needsYouItemKey, needsYouPlainText, NEEDS_YOU_ANSWER_HEADER, parseNeedsYouAnswer, parseNeedsYouTarget, splitNeedsYouItems, type FlywheelNeedsYouItem, type TickMarker, type TickMarkerPhase } from '@overdeck/contracts';

export type { TickMarker, TickMarkerPhase };

export const TICK_MARKER_PREFIX = 'flywheel-tick:';

const PHASES: ReadonlySet<TickMarkerPhase> = new Set<TickMarkerPhase>([
  'orient', 'pick', 'launch', 'watch', 'park', 'idle', 'stopping',
]);

export function formatTickMarker(t: TickMarker): string {
  const inFlight = t.inFlight.length ? t.inFlight.join(',') : 'none';
  return `${TICK_MARKER_PREFIX} tick=${t.tick} pick=${t.pick ?? 'none'} phase=${t.phase} in-flight=${inFlight} needs-you=${t.needsYou ?? 'none'}`;
}

function noneToNull(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' || trimmed === 'none' ? null : trimmed;
}

function parseLine(line: string): TickMarker | null {
  const start = line.indexOf(TICK_MARKER_PREFIX);
  if (start === -1) return null;
  let body = line.slice(start + TICK_MARKER_PREFIX.length).trim();
  // Markdown renderers and some harnesses wrap the line in backticks.
  body = body.replace(/`+\s*$/, '');

  let needsYou: string | null = null;
  const needsIdx = body.search(/(?:^|\s)needs-you=/);
  if (needsIdx !== -1) {
    const valueStart = body.indexOf('needs-you=', needsIdx) + 'needs-you='.length;
    needsYou = noneToNull(body.slice(valueStart));
    body = body.slice(0, needsIdx);
  }

  const fields = new Map<string, string>();
  for (const token of body.split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    fields.set(token.slice(0, eq), token.slice(eq + 1));
  }

  const tick = Number(fields.get('tick'));
  if (!Number.isFinite(tick)) return null;
  const rawPhase = fields.get('phase') ?? '';
  const phase: TickMarkerPhase = PHASES.has(rawPhase as TickMarkerPhase) ? (rawPhase as TickMarkerPhase) : 'watch';
  const inFlightRaw = noneToNull(fields.get('in-flight'));
  return {
    tick,
    pick: noneToNull(fields.get('pick')),
    phase,
    inFlight: inFlightRaw ? inFlightRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
    needsYou,
  };
}

/** Parse the last valid marker line in `text`, or `null` when there is none. */
export function parseTickMarker(text: string): TickMarker | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parsed = parseLine(lines[i] ?? '');
    if (parsed) return parsed;
  }
  return null;
}

/** The minimal message shape the finder needs — `ChatMessage` satisfies it. */
export interface TickMarkerMessage {
  role: string;
  text: string;
  createdAt: string;
  id?: string;
}

/**
 * The newest tick from a transcript, oldest-first. Only assistant messages
 * count: the stop and report requests the operator sends contain a
 * `flywheel-tick:` template, and the skill's own example lands in a user
 * turn when the slash command expands.
 */
export function findLastTick(
  messages: readonly TickMarkerMessage[],
): (TickMarker & { at: string; messageId?: string }) | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== 'assistant' || !message.text.includes(TICK_MARKER_PREFIX)) continue;
    const parsed = parseTickMarker(message.text);
    if (parsed) return { ...parsed, at: message.createdAt, ...(message.id ? { messageId: message.id } : {}) };
  }
  return null;
}

/**
 * The newest tick's needs-you items, each with the oldest tick message of its
 * current unbroken run (PAN-5198). Walks tick messages newest first, using the
 * same assistant-only rule as `findLastTick`, and stops once every item's run
 * has ended. A run that reaches the oldest tick in `messages` ends there.
 *
 * PAN-7710: an item also carries the newest answer the operator sent for it
 * since it was raised, so every page shows it as answered without stored state.
 */
export function resolveNeedsYouItems(messages: readonly TickMarkerMessage[]): FlywheelNeedsYouItem[] {
  type Seen = { tick: number; at: string; messageId?: string; text: string };
  let items: Array<{ text: string; key: string; first: Seen }> | null = null;
  const open = new Set<string>();
  const answers = new Map<string, { text: string; at: string }>();
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'user') collectAnswers(message, answers);
    if (!message || message.role !== 'assistant' || !message.text.includes(TICK_MARKER_PREFIX)) continue;
    const parsed = parseTickMarker(message.text);
    if (!parsed) continue;
    const here: Seen = { tick: parsed.tick, at: message.createdAt, text: message.text, ...(message.id ? { messageId: message.id } : {}) };
    if (items === null) {
      items = splitNeedsYouItems(parsed.needsYou).map((text) => ({ text, key: needsYouItemKey(text), first: here }));
      for (const item of items) open.add(item.key);
    } else {
      const keys = new Set(splitNeedsYouItems(parsed.needsYou).map(needsYouItemKey));
      for (const item of items) {
        if (!open.has(item.key)) continue;
        if (keys.has(item.key)) item.first = here;
        else open.delete(item.key);
      }
    }
    if (open.size === 0) break;
  }
  return (items ?? []).map(({ text, key, first }) => {
    const context = needsYouContext(first.text, text);
    const answer = answers.get(key);
    return {
      text,
      firstRaisedTick: first.tick,
      firstRaisedAt: first.at,
      ...(first.messageId ? { firstRaisedMessageId: first.messageId } : {}),
      ...(context ? { context } : {}),
      // An older answer belongs to an earlier run of the same words.
      ...(answer && Date.parse(answer.at) >= Date.parse(first.at) ? { answer } : {}),
    };
  });
}

/** Adds the answers in one user message; it can hold several when they were queued. A newer message was read first and wins. */
function collectAnswers(message: TickMarkerMessage, answers: Map<string, { text: string; at: string }>): void {
  if (!message.text.includes(NEEDS_YOU_ANSWER_HEADER)) return;
  for (const part of message.text.split(NEEDS_YOU_ANSWER_HEADER).slice(1).reverse()) {
    const parsed = parseNeedsYouAnswer(NEEDS_YOU_ANSWER_HEADER + part);
    if (parsed && !answers.has(parsed.key)) answers.set(parsed.key, { text: parsed.answer, at: message.createdAt });
  }
}

/** Most visible characters of the asking paragraph on a Needs-you card (PAN-7710 D-3). */
export const NEEDS_YOU_CONTEXT_MAX = 600;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// CodeRabbit (PAN-6356): `\b` is ASCII-only, so it fails around a word with a
// Unicode letter (e.g. "café" before a space never gets a trailing \b). Item
// words can contain any Unicode letter/number, so match them with boundaries
// defined the same way their tokens were extracted.
function wordBoundaryPattern(word: string): string {
  return `(?<![\\p{L}\\p{N}])${escapeRegex(word)}(?![\\p{L}\\p{N}])`;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const TABLE_ROW_RE = /^\s*\|/;
const HEADING_RE = /^\s{0,3}#{1,6}\s+/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const QUOTE_RE = /^\s*>\s?/;

/**
 * Splits a tick message's prose into blocks — one paragraph, list item (with
 * its continuation lines), heading, or table row — for the needs-you block
 * rule (PAN-6356 FR-2, D10). Fenced code and the tick marker line are
 * dropped; table separator rows are dropped. Leading `>` quote markers, list
 * markers and heading `#`s are stripped from their block's text.
 */
export function needsYouBlocks(messageText: string): string[] {
  const blocks: string[] = [];
  let current: string | null = null;
  let inFence = false;
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const flush = (): void => {
    if (current !== null) {
      const cleaned = current.replace(/\s+/g, ' ').trim();
      if (cleaned) blocks.push(cleaned);
      current = null;
    }
  };

  for (const rawLine of messageText.split('\n')) {
    if (rawLine.includes(TICK_MARKER_PREFIX)) continue;
    const fenceMatch = FENCE_RE.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        flush();
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        // CodeRabbit (PAN-6356): close only with a fence of the same
        // character and at least the opening length — a shorter or
        // mismatched fence-like line inside is still code content.
        inFence = false;
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;
    if (rawLine.trim() === '') {
      flush();
      continue;
    }
    if (TABLE_SEPARATOR_RE.test(rawLine)) {
      flush();
      continue;
    }
    if (TABLE_ROW_RE.test(rawLine)) {
      flush();
      const stripped = rawLine.trim().replace(/^\|/, '').replace(/\|$/, '');
      const cleaned = stripped.replace(/\s+/g, ' ').trim().replaceAll(' | ', ' · ');
      if (cleaned) blocks.push(cleaned);
      continue;
    }

    let line = rawLine;
    const quoteMatch = QUOTE_RE.exec(line);
    if (quoteMatch) line = line.slice(quoteMatch[0].length);

    if (HEADING_RE.test(line)) {
      flush();
      const stripped = line.replace(HEADING_RE, '');
      const cleaned = stripped.replace(/\s+/g, ' ').trim();
      if (cleaned) blocks.push(cleaned);
      continue;
    }

    const listMatch = LIST_ITEM_RE.exec(line);
    if (listMatch) {
      flush();
      current = line.slice(listMatch[0].length);
      continue;
    }

    current = current === null ? line : `${current} ${line}`;
  }
  flush();
  return blocks;
}

const STOPWORDS: ReadonlySet<string> = new Set([
  'that', 'this', 'with', 'from', 'have', 'will', 'should', 'would', 'could', 'about', 'there', 'their',
  'then', 'than', 'when', 'what', 'which', 'into', 'they', 'them', 'were', 'been', 'also', 'only', 'still',
  'just', 'does', 'done', 'your', 'after', 'before', 'because', 'while', 'where', 'some', 'more', 'most',
  'each', 'other', 'over', 'under',
]);

function itemWordsOf(label: string): Set<string> {
  const words = new Set<string>();
  for (const match of label.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    if (word.length >= 4 && !STOPWORDS.has(word)) words.add(word);
  }
  return words;
}

function idsOf(label: string): string[] {
  const ids = new Set<string>();
  for (const match of label.matchAll(/\b[A-Z]{2,}-\d+\b/g)) ids.add(match[0]);
  return [...ids];
}

const ISSUE_ID_RE = /\b[A-Z]{2,}-\d+\b/;
/** A `?` that ends a sentence: the end, a space, or a closing mark follows. */
const ASKS_RE = /\?(?=$|[\s"')\]*_”’])/;

interface BlockScore {
  index: number;
  text: string;
  idCount: number;
  wordCount: number;
  asks: boolean;
}

function scoreBlock(index: number, block: string, ids: readonly string[], words: ReadonlySet<string>): BlockScore {
  const text = needsYouPlainText(block);
  return {
    index,
    text,
    idCount: ids.filter((id) => new RegExp(`\\b${escapeRegex(id)}\\b`, 'i').test(text)).length,
    wordCount: [...words].filter((word) => new RegExp(wordBoundaryPattern(word), 'iu').test(text)).length,
    asks: ASKS_RE.test(text),
  };
}

/** Most ids, then most words, then earliest. */
function bestOf(scored: readonly BlockScore[]): BlockScore | undefined {
  return scored.reduce<BlockScore | undefined>((best, block) => {
    if (!best || block.idCount > best.idCount) return block;
    return block.idCount === best.idCount && block.wordCount > best.wordCount ? block : best;
  }, undefined);
}

/**
 * The asking block (PAN-7710 D-1): which block of a tick message puts the item
 * to the operator. Its index, or null when no block belongs to the item. This
 * rule exists only here: the page finds the paragraph by the text it shows.
 */
export function pickNeedsYouBlock(blocks: readonly string[], itemText: string): number | null {
  const label = needsYouPlainText(parseNeedsYouTarget(itemText).label);
  const ids = idsOf(label);
  const words = itemWordsOf(label);
  const scored = blocks.map((block, index) => scoreBlock(index, block, ids, words));

  const named = scored.filter((block) => block.idCount > 0);
  const candidates = named.length > 0 || words.size === 0
    ? named
    : scored.filter((block) => block.wordCount >= Math.min(2, words.size));
  const top = bestOf(candidates);
  if (!top) return null;

  // A question that names none of the item's ids can be about something else.
  const asking = bestOf(candidates.filter((block) => block.asks));
  if (asking && (asking.idCount > 0 || asking === top
    || (asking.wordCount * 2 >= top.wordCount && !ISSUE_ID_RE.test(asking.text)))) return asking.index;

  // "Should I start them?" often stands below what it is about, and names nothing.
  const last = named.length > 0 ? candidates[candidates.length - 1]! : top;
  const own = new Set(ids);
  for (const block of scored.slice(last.index + 1, last.index + 3)) {
    if (idsOf(block.text).some((id) => !own.has(id))) break;
    if (block.asks) return block.index;
  }
  return top.index;
}

/** `text` cut to {@link NEEDS_YOU_CONTEXT_MAX} characters around `anchor`, with `…` at each cut edge. */
function cutAround(text: string, anchor: number): string {
  // The two marks count, so the result never exceeds the limit.
  const room = NEEDS_YOU_CONTEXT_MAX - 2;
  const start = Math.max(0, Math.min(anchor, text.length - room));
  const end = start + room;
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

/** Where a long block is cut: some words before the sentence that asks, else before the item's first id. */
function anchorOf(text: string, itemText: string): number {
  const question = ASKS_RE.exec(text);
  if (question) {
    const sentence = Math.max(...['. ', '! ', '? ', ': '].map((end) => text.lastIndexOf(end, question.index - 1) + 1), 0);
    // A sentence longer than the room keeps its question mark.
    return Math.max(sentence - 200, question.index - NEEDS_YOU_CONTEXT_MAX + 42, 0);
  }
  const positions = idsOf(itemText)
    .map((id) => new RegExp(`\\b${escapeRegex(id)}\\b`, 'i').exec(text)?.index ?? -1)
    .filter((index) => index >= 0);
  return positions.length > 0 ? Math.max(0, Math.min(...positions) - 40) : 0;
}

/**
 * What a Needs-you card shows below the item (PAN-7710 D-3): the Markdown of
 * the asking block, whole. A block with more than {@link NEEDS_YOU_CONTEXT_MAX}
 * visible characters is cut as plain text, so no link or bold mark is split.
 * Null when no block of the message belongs to the item.
 */
export function needsYouContext(messageText: string, itemText: string): string | null {
  const blocks = needsYouBlocks(messageText);
  const index = pickNeedsYouBlock(blocks, itemText);
  if (index === null) return null;
  const text = needsYouPlainText(blocks[index]!);
  return text.length <= NEEDS_YOU_CONTEXT_MAX ? blocks[index]! : cutAround(text, anchorOf(text, itemText));
}
