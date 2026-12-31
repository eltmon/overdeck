/**
 * PAN-8083 — after a press that opens a tab, while the whole issue scrolls: show the start of that tab. The shell is the one
 * scroller there, so without this the next tab opens in its middle, and a press at the top of the issue changes
 * something below the window. With today's scroller in the tab nothing moves: the row of tabs is not sticky there.
 */

/** With less of the tab than this in sight, the press looks as if it did nothing. */
const ENOUGH_PX = 200;
/** How long a tab may take to load before the press stops mattering. */
const LOAD_MS = 5_000;
/** With one of these the person has moved, and the page is theirs again. */
const MOVES = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

let stopWaiting = () => {};

export function showTabStart(body: HTMLElement | null): void {
  stopWaiting();
  const shell = body?.closest<HTMLElement>('[data-issue-scroller]');
  const row = shell?.querySelector<HTMLElement>('[data-section="DrawerTabs"]');
  if (!body || !shell || !row || getComputedStyle(row).position !== 'sticky') return;
  const shellBox = shell.getBoundingClientRect();
  const rowBox = row.getBoundingClientRect();
  const bodyTop = body.getBoundingClientRect().top;
  // An empty dock has no height and stands after the body, not at the bottom of the shell.
  const dockBox = shell.querySelector<HTMLElement>('[data-message-dock]')?.getBoundingClientRect();
  const floor = dockBox && dockBox.height > 0 ? dockBox.top : shellBox.bottom;
  // A pixel of rounding is no reason to move.
  if (bodyTop >= rowBox.bottom - 1 && floor - bodyTop >= ENOUGH_PX) return;

  const below = () => body.getBoundingClientRect().top - row.getBoundingClientRect().height - shell.getBoundingClientRect().top;
  /** Scrolls the start of the tab to the row. False while the shell cannot scroll that far. */
  const reach = () => {
    shell.scrollTop += below();
    return Math.abs(below()) <= 1;
  };
  if (reach()) return;
  // The tab is still loading and is too short to stand there. Go on when it grows.
  const observer = new ResizeObserver(() => { if (reach()) stopWaiting(); });
  const timer = setTimeout(() => stopWaiting(), LOAD_MS);
  stopWaiting = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const move of MOVES) shell.removeEventListener(move, stopWaiting);
    stopWaiting = () => {};
  };
  for (const move of MOVES) shell.addEventListener(move, stopWaiting, { passive: true });
  observer.observe(body);
}
