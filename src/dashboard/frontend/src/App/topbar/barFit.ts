/**
 * PAN-8332 — the top bar measures itself and gives way in steps, so nothing leaves
 * the window. `useBarFit` sets the steps taken in the bar's `data-out`, which the
 * classes of the bar's parts read (`group-data-[out~=<step>]/topbar:`), and writes
 * what left the bar to `useBarOut`, which the health menu lists (`MovedControls.tsx`).
 *
 * Width rules cannot do this: whether one width has room depends on the signs, their
 * counts, the theme's font and a touch screen.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { create } from 'zustand';

/** The steps in their order; each adds to those before it. */
export const BAR_STEPS = [
  'chip-words', // the word "Overdeck" goes, the network notice is cut short, and "Low-cost mode" shows only its icons
  'rate', // the token graph and rate leave the agents button
  'padding', // the buttons at the right and the gaps between them get tighter
  'quiet', // sound and theme move into the health menu
  'feed', // the Activity feed button moves there
  'chips', // the exception chips move there, and the cloud stands for the network notice
  'agents-words', // the agents button shows its dot and number
  'sign-words', // "Needs you", "To approve" and "Resume" show dot and number
] as const;

/** True while the bar does not show the group. */
export const useBarOut = create<{ quiet: boolean; feed: boolean; chips: boolean }>(() => ({
  quiet: false,
  feed: false,
  chips: false,
}));

/** The bar's right padding, which the last part must not reach into. */
const BAR_PADDING_PX = 12;

/** Whether the signs end inside the bar's padding and the crumb's texts fit its box. */
function fits(bar: HTMLElement, signs: Element): boolean {
  const box = bar.getBoundingClientRect();
  // A bar without a box is not laid out: there is nothing to give way to.
  if (box.width === 0) return true;
  if (signs.getBoundingClientRect().right > box.right - BAR_PADDING_PX + 0.5) return false;
  // A crumb that is too narrow lets its texts lie over the search box.
  const crumb = bar.querySelector('[data-testid="topbar-crumb"]');
  return !crumb || crumb.scrollWidth <= crumb.clientWidth;
}

/** Starts from no step, takes the next one while the bar does not fit, and says which it took. */
function takeSteps(bar: HTMLElement, signs: Element): readonly string[] {
  let taken = 0;
  bar.removeAttribute('data-out');
  while (taken < BAR_STEPS.length && !fits(bar, signs)) {
    taken += 1;
    bar.setAttribute('data-out', BAR_STEPS.slice(0, taken).join(' '));
  }
  return BAR_STEPS.slice(0, taken);
}

/** A menu changes every second while open and takes no room in the bar. */
function isInMenu(node: Node): boolean {
  const element = node instanceof Element ? node : node.parentElement;
  return !!element?.closest('[role="dialog"], [role="menu"]');
}

/**
 * For the bar's element, whose last child holds the signs. It writes the DOM and the
 * store and no React state, so the bar's owner does not re-render. Both observers run
 * before the paint, so nobody sees the steps being taken.
 */
export function useBarFit(): RefObject<HTMLDivElement | null> {
  const barRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = barRef.current;
    const signs = bar?.lastElementChild;
    if (!bar || !signs || typeof ResizeObserver === 'undefined') return;

    const measure = () => {
      const steps = takeSteps(bar, signs);
      const next = {
        quiet: steps.includes('quiet'),
        feed: steps.includes('feed'),
        // Below Tailwind's `sm` the bar hides the exception chips at every step.
        chips: steps.includes('chips') || window.innerWidth < 640,
      };
      const out = useBarOut.getState();
      if (out.quiet !== next.quiet || out.feed !== next.feed || out.chips !== next.chips) useBarOut.setState(next);
    };
    measure();

    // The signs too: a font or a theme changes their size and not the bar's.
    const sizes = new ResizeObserver(measure);
    sizes.observe(bar);
    sizes.observe(signs);
    // Not attributes: `data-out` is one, and this would call itself.
    const changes = new MutationObserver((records) => {
      if (records.some((record) => !isInMenu(record.target))) measure();
    });
    changes.observe(bar, { childList: true, characterData: true, subtree: true });
    return () => {
      sizes.disconnect();
      changes.disconnect();
    };
  }, []);
  return barRef;
}
