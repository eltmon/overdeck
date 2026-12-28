/**
 * The way from a Flywheel Needs-you card to the paragraph that asks (PAN-6356, PAN-7710).
 *
 * The server chooses the paragraph and sends its text to the card. "Show message" hands the same
 * text over, and `findNeedsYouPassageElement` finds the rendered block that holds it, so what the
 * card shows and what the conversation marks are always the same paragraph.
 *
 * The jump crosses from `FlywheelPage` to `MessagesTimeline`, two different component trees, so
 * the request travels through a one-shot channel keyed by message id (precedent:
 * `flywheelReveal.ts`). The timeline reports back through it, and the card says how it ended.
 */
import { needsYouPlainText } from '@overdeck/contracts';

import { escapeDataAttributeValue } from '../components/chat/messagesTimeline/helpers';

export const NEEDS_YOU_PASSAGE_MARK_MS = 6_000;
export const NEEDS_YOU_PASSAGE_ATTR = 'data-needs-you-passage';
/** The look of a revealed card in `FlywheelNeedsYouCards`. */
export const NEEDS_YOU_PASSAGE_CLASSES = [
  'rounded-sm', 'bg-[color-mix(in_srgb,var(--warning)_18%,transparent)]', 'ring-1', 'ring-warning',
] as const;

/** How often, and for how long, the row and its Markdown may take to render. */
const LOOK_INTERVAL_MS = 150;
const LOOK_FOR_MS = 2_000;
/** Far back in a long conversation, many pages load before the message is there. */
const REQUEST_LIFETIME_MS = 10 * 60_000;
/** The share of the passage's words a block must hold. */
const MIN_SHARE = 0.6;

/** `marked`; the message is open but no block matches; or no loaded or older page holds the message. */
export type NeedsYouPassageOutcome = 'marked' | 'message-only' | 'missing';

const PASSAGE_CANDIDATE_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, tr';

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

// CodeRabbit (PAN-6356): textContent would pull in a nested candidate's own
// text too (e.g. a list item that wraps a nested list). Strip nested candidates
// out of a clone first, so each candidate counts only its own text; in `li > p`
// the `li` has none left and the `p` counts.
function candidateText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement;
  for (const nested of clone.querySelectorAll(PASSAGE_CANDIDATE_SELECTOR)) nested.remove();
  // Cells have no space between them.
  for (const cell of clone.querySelectorAll('td, th')) cell.append(' ');
  return (clone.textContent ?? '').trim();
}

/**
 * The rendered block inside `row` that holds the largest share of the passage's words, the
 * shortest on a tie; null when none holds {@link MIN_SHARE} of them. `passage` is the card's
 * text: Markdown, or plain text cut with `…`.
 */
export function findNeedsYouPassageElement(row: HTMLElement, passage: string): HTMLElement | null {
  const wanted = wordsOf(needsYouPlainText(passage));
  if (wanted.size === 0) return null;
  let best: { el: HTMLElement; share: number; length: number } | null = null;
  for (const el of row.querySelectorAll<HTMLElement>(PASSAGE_CANDIDATE_SELECTOR)) {
    const text = candidateText(el);
    const words = wordsOf(text);
    const share = [...wanted].filter((word) => words.has(word)).length / wanted.size;
    if (share < MIN_SHARE) continue;
    if (!best || share > best.share || (share === best.share && text.length < best.length)) best = { el, share, length: text.length };
  }
  return best?.el ?? null;
}

function isOutside(root: HTMLElement, element: HTMLElement): boolean {
  const view = root.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return box.bottom < view.top || box.top > view.bottom;
}

/**
 * Scrolls to the passage in `root`'s row `rowId` and marks it for {@link NEEDS_YOU_PASSAGE_MARK_MS}.
 * Looks for it for {@link LOOK_FOR_MS}, because the virtualizer can mount the row, and Markdown
 * can render, after the jump. When React replaces the marked element, the new one takes the mark
 * without a second scroll. Returns a function that takes the mark off early.
 */
export function revealNeedsYouPassage(
  root: HTMLElement,
  rowId: string,
  passage: string | null,
  onOutcome: (outcome: NeedsYouPassageOutcome) => void,
): () => void {
  let marked: HTMLElement | null = null;
  let endsAt = Date.now() + LOOK_FOR_MS;
  let settled = false;
  let interval: ReturnType<typeof setInterval> | null = null;

  const find = (): HTMLElement | null => {
    const row = root.querySelector<HTMLElement>(`[data-search-row-id="${escapeDataAttributeValue(rowId)}"]`);
    return row && passage ? findNeedsYouPassageElement(row, passage) : null;
  };
  const mark = (element: HTMLElement): void => {
    element.setAttribute(NEEDS_YOU_PASSAGE_ATTR, 'true');
    element.classList.add(...NEEDS_YOU_PASSAGE_CLASSES);
    marked = element;
  };
  const stop = (): void => {
    window.cancelAnimationFrame(frame);
    if (interval !== null) clearInterval(interval);
    interval = null;
    marked?.removeAttribute(NEEDS_YOU_PASSAGE_ATTR);
    marked?.classList.remove(...NEEDS_YOU_PASSAGE_CLASSES);
    marked = null;
  };

  const look = (): void => {
    const over = Date.now() >= endsAt;
    if (marked) {
      if (over) return stop();
      if (!settled) {
        // The virtualizer measures the row after its jump and can move the passage out of view.
        settled = true;
        if (marked.isConnected && isOutside(root, marked)) marked.scrollIntoView({ block: 'center' });
      }
      if (!marked.isConnected) {
        const element = find();
        if (element) mark(element);
      }
      return;
    }
    const element = find();
    if (element) {
      element.scrollIntoView({ block: 'center' });
      mark(element);
      endsAt = Date.now() + NEEDS_YOU_PASSAGE_MARK_MS;
      onOutcome('marked');
    } else if (over || !passage) {
      stop();
      onOutcome('message-only');
    }
  };

  const frame = window.requestAnimationFrame(() => {
    interval = setInterval(look, LOOK_INTERVAL_MS);
    look();
  });
  return stop;
}

interface NeedsYouPassageRequest {
  /** The card's text; null when the server found no paragraph for the item. */
  passage: string | null;
  onOutcome: (outcome: NeedsYouPassageOutcome) => void;
}

/** One-shot request slot (PAN-6356 D8), keyed by message id. */
let pending: (NeedsYouPassageRequest & { messageId: string; at: number }) | null = null;

function pendingFor(messageId: string): typeof pending {
  if (pending && Date.now() - pending.at > REQUEST_LIFETIME_MS) pending = null;
  return pending?.messageId === messageId ? pending : null;
}

export function requestNeedsYouPassage(messageId: string, passage: string | null, onOutcome: NeedsYouPassageRequest['onOutcome']): void {
  pending = { messageId, passage, onOutcome, at: Date.now() };
}

/** Takes the request for `messageId`; one for another message stays. */
export function consumeNeedsYouPassage(messageId: string): NeedsYouPassageRequest | null {
  const request = pendingFor(messageId);
  if (request) pending = null;
  return request;
}

/** Says that the message was not found. The request stays: a row that arrives later is still marked. */
export function reportNeedsYouMessageMissing(messageId: string): void {
  pendingFor(messageId)?.onOutcome('missing');
}
