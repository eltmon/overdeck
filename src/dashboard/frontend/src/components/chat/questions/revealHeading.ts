/**
 * Moves the timeline to a heading inside a message, or to the start of the message when it has no such heading
 * (PAN-7670). The jump brings the middle of the message to the middle of the screen, and a long answer would
 * then show neither. The row can be missing at first, because the virtual list draws it after the scroll.
 */
import { escapeDataAttributeValue } from '../messagesTimeline/helpers';

const MAX_FRAMES = 10;
/** The rows above are measured after the first scroll, which can move the target. */
const AGAIN_MS = 150;
/** Room for the "Answer to" line. */
const TOP_PX = 48;
/** What the operator does to scroll: the wheel, a finger, the scrollbar, and the keys, which go to the focus. */
const OWN_SCROLL = ['wheel', 'touchmove', 'pointerdown'] as const;

/** As `headingOf` on the server gives it: one line, without its number and a colon at its end. */
const nameOf = (text: string): string => text.replace(/\s+/g, ' ').trim().replace(/^\d+[.)]\s*/, '').replace(/:$/, '');

function targetIn(row: HTMLElement, heading: string | undefined): HTMLElement {
  if (heading === undefined) return row;
  const name = nameOf(heading);
  // A bold line is a heading too. It can be the first line of a paragraph.
  return [...row.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6, strong')].find((element) => nameOf(element.textContent ?? '') === name) ?? row;
}

/** Returns a function that stops it. The operator's own scroll stops it too. */
export function revealHeading(root: HTMLElement, rowId: string, heading: string | undefined): () => void {
  let frames = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const scrollTo = (target: HTMLElement) => {
    root.scrollTop += target.getBoundingClientRect().top - root.getBoundingClientRect().top - TOP_PX;
  };
  const look = () => {
    const row = root.querySelector<HTMLElement>(`[data-search-row-id="${escapeDataAttributeValue(rowId)}"]`);
    if (!row) {
      frames += 1;
      if (frames < MAX_FRAMES) frame = requestAnimationFrame(look);
      return;
    }
    scrollTo(targetIn(row, heading));
    timer = setTimeout(() => {
      if (row.isConnected) scrollTo(targetIn(row, heading));
    }, AGAIN_MS);
  };
  let frame = requestAnimationFrame(look);
  const stop = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    for (const type of OWN_SCROLL) root.removeEventListener(type, stop);
    root.ownerDocument.removeEventListener('keydown', stop);
  };
  for (const type of OWN_SCROLL) root.addEventListener(type, stop, { passive: true });
  root.ownerDocument.addEventListener('keydown', stop);
  return stop;
}
