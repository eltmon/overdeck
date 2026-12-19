/**
 * The needs-you passage locator and reveal (PAN-6356 WI-2).
 *
 * A Flywheel Needs-you card's "show message" jump used to open the whole
 * tick message with no pointer to the item inside it. `pickNeedsYouBlock`
 * mirrors the block rule in `src/lib/flywheel/tick-marker.ts` — keep both in
 * step (PAN-6356) — but is declared again here rather than imported: the
 * frontend never imports `src/lib` (precedent: `useGitHubIdentities.ts`).
 * `findNeedsYouPassageElement` reruns that rule against the rendered row's
 * DOM, using the item's label, so a jump highlights the item's own passage
 * instead of a markdown-rendered paragraph that merely happens to be first
 * or last.
 *
 * The jump crosses from `FlywheelPage` to `MessagesTimeline`, two different
 * component trees, so the item text travels through a one-shot channel keyed
 * by message id (precedent: `flywheelReveal.ts`) rather than as a prop.
 */
import { parseNeedsYouTarget } from '@overdeck/contracts';

import { escapeDataAttributeValue } from '../components/chat/messagesTimeline/helpers';

export const NEEDS_YOU_PASSAGE_FLASH_MS = 2000;
export const NEEDS_YOU_PASSAGE_ATTR = 'data-needs-you-passage';
export const NEEDS_YOU_PASSAGE_CLASSES = ['rounded-sm', 'bg-amber-300/40', 'dark:bg-amber-400/20'] as const;

const MAX_REVEAL_FRAMES = 10;
const RECENTER_DELAY_MS = 150;
const PASSAGE_CHANNEL_LIFETIME_MS = 60_000;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// CodeRabbit (PAN-6356, mirrors src/lib/flywheel/tick-marker.ts): `\b` is
// ASCII-only, so it fails around a word with a Unicode letter (e.g. "café"
// before a space never gets a trailing \b).
function wordBoundaryPattern(word: string): string {
  return `(?<![\\p{L}\\p{N}])${escapeRegex(word)}(?![\\p{L}\\p{N}])`;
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

interface BlockScore {
  index: number;
  idCount: number;
  idAnchor: number;
  wordCount: number;
  wordAnchor: number;
}

function scoreBlock(index: number, block: string, ids: readonly string[], words: ReadonlySet<string>): BlockScore {
  let idCount = 0;
  let idAnchor = -1;
  for (const id of ids) {
    const match = new RegExp(`\\b${escapeRegex(id)}\\b`, 'i').exec(block);
    if (match) {
      idCount += 1;
      if (idAnchor === -1 || match.index < idAnchor) idAnchor = match.index;
    }
  }
  let wordCount = 0;
  let wordAnchor = -1;
  for (const word of words) {
    const match = new RegExp(wordBoundaryPattern(word), 'iu').exec(block);
    if (match) {
      wordCount += 1;
      if (wordAnchor === -1 || match.index < wordAnchor) wordAnchor = match.index;
    }
  }
  return { index, idCount, idAnchor, wordCount, wordAnchor };
}

/**
 * The needs-you block rule (PAN-6356 FR-2, D4, D5), scored over already-split
 * blocks: most shared tracker IDs, then most shared item words, earliest
 * block on a tie. Mirrors `pickNeedsYouBlock` in
 * `src/lib/flywheel/tick-marker.ts` — keep both in step (PAN-6356).
 */
export function pickNeedsYouBlock(blocks: readonly string[], itemText: string): { index: number; anchor: number } | null {
  const label = parseNeedsYouTarget(itemText).label;
  const ids = idsOf(label);
  const words = itemWordsOf(label);
  const scored = blocks.map((block, index) => scoreBlock(index, block, ids, words));

  if (ids.length > 0) {
    const named = scored.filter((c) => c.idCount > 0);
    if (named.length > 0) {
      const maxIds = Math.max(...named.map((c) => c.idCount));
      const top = named.filter((c) => c.idCount === maxIds);
      const maxWords = Math.max(...top.map((c) => c.wordCount));
      const winner = top.find((c) => c.wordCount === maxWords)!;
      return { index: winner.index, anchor: winner.idAnchor };
    }
  }

  if (words.size > 0) {
    const minShared = Math.min(2, words.size);
    const eligible = scored.filter((c) => c.wordCount >= minShared);
    if (eligible.length > 0) {
      const maxWords = Math.max(...eligible.map((c) => c.wordCount));
      const winner = eligible.find((c) => c.wordCount === maxWords)!;
      return { index: winner.index, anchor: winner.wordAnchor };
    }
  }

  return null;
}

const PASSAGE_CANDIDATE_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, tr';

// CodeRabbit (PAN-6356): textContent would pull in a nested candidate's own
// text too (e.g. a list item that wraps a nested list), letting the parent
// tie — and by DOM order beat — the nested block that is the real passage.
// Strip nested candidates out of a clone first, so each candidate scores only
// its own text; the simple `li > p` case still works, since the `li`'s own
// text becomes empty and the `p` is scored on its own.
function candidateText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement;
  for (const nested of Array.from(clone.querySelectorAll(PASSAGE_CANDIDATE_SELECTOR))) {
    nested.remove();
  }
  return (clone.textContent ?? '').replace(/flywheel-tick:[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The rendered block inside `row` that is the item's own passage (PAN-6356
 * FR-8). Candidates are `p, li, h1–h6, blockquote, tr` elements, matching the
 * server's block grammar. The conversation timeline hides marker lines in
 * assistant messages since PAN-6814 (`stripFlywheelTickLines`); the
 * `flywheel-tick:` strip in `candidateText` stays as a guard for a marker
 * quoted elsewhere in a message, which would otherwise always win, since it
 * repeats the item text verbatim. On an exact score tie a descendant wins
 * over its ancestor (an `li` wins over a `p` it contains and vice versa only
 * through overlap, so only the first ancestor/descendant pair tie is
 * resolved this way).
 */
export function findNeedsYouPassageElement(row: HTMLElement, itemText: string): HTMLElement | null {
  const candidates = Array.from(row.querySelectorAll<HTMLElement>(PASSAGE_CANDIDATE_SELECTOR));
  const texts = candidates.map((el) => candidateText(el));
  const nonEmpty = candidates
    .map((el, index) => ({ el, text: texts[index]! , index }))
    .filter((c) => c.text.length > 0);
  if (nonEmpty.length === 0) return null;

  const label = parseNeedsYouTarget(itemText).label;
  const ids = idsOf(label);
  const words = itemWordsOf(label);
  const scored = nonEmpty.map((c) => ({ ...c, ...scoreBlock(c.index, c.text, ids, words) }));

  let winners: typeof scored = [];
  if (ids.length > 0) {
    const named = scored.filter((c) => c.idCount > 0);
    if (named.length > 0) {
      const maxIds = Math.max(...named.map((c) => c.idCount));
      const top = named.filter((c) => c.idCount === maxIds);
      const maxWords = Math.max(...top.map((c) => c.wordCount));
      winners = top.filter((c) => c.wordCount === maxWords);
    }
  }
  if (winners.length === 0 && words.size > 0) {
    const minShared = Math.min(2, words.size);
    const eligible = scored.filter((c) => c.wordCount >= minShared);
    if (eligible.length > 0) {
      const maxWords = Math.max(...eligible.map((c) => c.wordCount));
      winners = eligible.filter((c) => c.wordCount === maxWords);
    }
  }
  if (winners.length === 0) return null;

  let best = winners[0]!;
  for (const candidate of winners.slice(1)) {
    if (best.el.contains(candidate.el)) best = candidate;
  }
  return best.el;
}

/**
 * Marks `root`'s row `rowId` with the item's passage element highlighted for
 * {@link NEEDS_YOU_PASSAGE_FLASH_MS} (PAN-6356 FR-6, FR-7, D7, D9). Retries up
 * to {@link MAX_REVEAL_FRAMES} animation frames for the row to render (a
 * jump can arrive before the virtualizer mounts it), then scrolls the
 * passage to the timeline's centre, with one re-centre shortly after in case
 * the row virtualizer settles its own scroll afterward. Returns a cancel
 * function that undoes the highlight early; safe to call multiple times.
 */
export function revealNeedsYouPassage(root: HTMLElement, rowId: string, itemText: string): () => void {
  let frame = 0;
  let rafHandle: number | null = null;
  let flashTimeout: ReturnType<typeof setTimeout> | null = null;
  let recenterTimeout: ReturnType<typeof setTimeout> | null = null;
  let marked: HTMLElement | null = null;

  const unmark = (): void => {
    if (!marked) return;
    marked.removeAttribute(NEEDS_YOU_PASSAGE_ATTR);
    marked.classList.remove(...NEEDS_YOU_PASSAGE_CLASSES);
    marked = null;
  };

  const cancel = (): void => {
    if (rafHandle !== null) window.cancelAnimationFrame(rafHandle);
    if (flashTimeout !== null) clearTimeout(flashTimeout);
    if (recenterTimeout !== null) clearTimeout(recenterTimeout);
    rafHandle = null;
    flashTimeout = null;
    recenterTimeout = null;
    unmark();
  };

  const tryFind = (): void => {
    const row = root.querySelector<HTMLElement>(`[data-search-row-id="${escapeDataAttributeValue(rowId)}"]`);
    if (!row) {
      frame += 1;
      if (frame >= MAX_REVEAL_FRAMES) return;
      rafHandle = window.requestAnimationFrame(tryFind);
      return;
    }
    const element = findNeedsYouPassageElement(row, itemText);
    if (!element) return;

    element.scrollIntoView({ block: 'center' });
    element.setAttribute(NEEDS_YOU_PASSAGE_ATTR, 'true');
    element.classList.add(...NEEDS_YOU_PASSAGE_CLASSES);
    marked = element;

    recenterTimeout = setTimeout(() => {
      if (element.isConnected) element.scrollIntoView({ block: 'center' });
    }, RECENTER_DELAY_MS);
    flashTimeout = setTimeout(unmark, NEEDS_YOU_PASSAGE_FLASH_MS);
  };

  rafHandle = window.requestAnimationFrame(tryFind);
  return cancel;
}

/** One-shot passage request slot (PAN-6356 D8), keyed by message id. */
let pendingPassage: { messageId: string; itemText: string; at: number } | null = null;

export function requestNeedsYouPassage(messageId: string, itemText: string): void {
  pendingPassage = { messageId, itemText, at: Date.now() };
}

/** Consumes the request for `messageId` when it matches and has not expired; otherwise leaves it alone. */
export function consumeNeedsYouPassage(messageId: string): string | null {
  if (!pendingPassage) return null;
  if (pendingPassage.messageId !== messageId) return null;
  const { itemText, at } = pendingPassage;
  if (Date.now() - at > PASSAGE_CHANNEL_LIFETIME_MS) {
    pendingPassage = null;
    return null;
  }
  pendingPassage = null;
  return itemText;
}
