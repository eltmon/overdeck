/**
 * PAN-8265 — from 640 px on the body of the tab scrolls, and a waiting card above it takes up to half of the window.
 * When that leaves the body less than `QUESTION_ROOM`, the shell gets `data-whole-scroll`, and the classes with
 * `whole-scroll:` make the whole issue scroll, as they always do in a narrow window.
 *
 * What counts is the room that the layout without the attribute gives, also while the attribute is there. So the
 * attribute cannot change because of its own effect. A `ResizeObserver` runs before the paint: no frame shows the other
 * layout.
 */

/** With less room than this in px, the transcript has only a few lines beside a question. */
export const QUESTION_ROOM = 360;

const CARD = '[data-section="NeedsYouSlot"] > :first-child';

export function followQuestionRoom(body: HTMLElement): () => void {
  const shell = body.closest<HTMLElement>('[data-issue-scroller]');
  const row = shell?.querySelector<HTMLElement>('[data-section="DrawerTabs"]');
  if (!shell || !row) return () => {};

  const roomToday = () => {
    // The drawer opens with a scale, and no resize event follows that animation.
    const scale = shell.getBoundingClientRect().height / shell.offsetHeight;
    // The top of the body, not of the row: a sticky row does not move with the scroll.
    const bodyTop = (body.getBoundingClientRect().top - shell.getBoundingClientRect().top) / scale + shell.scrollTop;
    // The places at the end of the row can take a line of their own. Without the attribute they are not there.
    const lastTab = [...row.querySelectorAll('[role="tab"]')].at(-1);
    const rowToday = lastTab ? (lastTab.getBoundingClientRect().bottom - row.getBoundingClientRect().top) / scale + 1 : row.offsetHeight;
    // Each time anew: another card can have taken its place.
    const card = shell.querySelector<HTMLElement>(CARD);
    const cardMore = card ? card.offsetHeight - Math.min(card.scrollHeight, window.innerHeight / 2) : 0;
    return Math.round(shell.clientHeight - (bodyTop - row.offsetHeight + rowToday) + cardMore);
  };
  const end = () => {
    if (!shell.hasAttribute('data-whole-scroll')) return;
    // The box of the full page keeps its position while it does not scroll, and the next question would open in the middle.
    if (window.matchMedia('(min-width: 640px)').matches) shell.scrollTop = 0;
    shell.removeAttribute('data-whole-scroll');
  };
  const decide = () => {
    if (roomToday() < QUESTION_ROOM) shell.setAttribute('data-whole-scroll', '');
    else end();
  };

  decide();
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(decide);
  const parts = ['[data-section="Header bar"]', '[data-section="PhaseTimeline"]', '[data-testid="issue-top-band"]'].map((part) => shell.querySelector(part));
  // Never the body: its height is what changes here.
  for (const part of [shell, row, ...parts]) if (part) observer?.observe(part);
  return () => {
    observer?.disconnect();
    end();
  };
}
