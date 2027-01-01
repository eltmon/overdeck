/** What is wrong with the layout of the top bar (PAN-7787, PAN-8332). Vitest lays nothing out, so a browser measures it. */
import type { Page } from '@playwright/test';

/**
 * The parts of the bar from left to right: what overlaps the part before it, and how far the last one
 * reaches into the bar's 12 px padding.
 */
export const barFaults = (page: Page) => page.getByTestId('topbar').evaluate((bar) => {
  const part = (id: string) => bar.querySelector(`[data-testid="${id}"]`);
  // The wrappers of several controls count as those controls.
  const wrappers = ['topbar-exception-chips', 'topbar-quiet-controls'];
  const signs = [...bar.lastElementChild!.children]
    .flatMap((el) => (wrappers.includes(el.getAttribute('data-testid') ?? '') ? [...el.children] : [el]));
  const boxes = [part('topbar-open-navigation'), part('topbar-brand'), part('topbar-version'), part('topbar-crumb'), part('topbar-search'), ...signs]
    .filter((el): el is Element => el !== null && el.getBoundingClientRect().width > 0)
    .map((el) => {
      // A crumb text that does not shrink reaches out of the crumb's own box.
      const own = el.getAttribute('data-testid') === 'topbar-crumb' ? [el, ...el.children] : [el];
      return {
        name: el.getAttribute('data-testid') ?? el.querySelector('[data-testid]')?.getAttribute('data-testid') ?? el.textContent,
        left: el.getBoundingClientRect().left,
        right: Math.max(...own.map((node) => node.getBoundingClientRect().right)),
      };
    });
  const faults = boxes.slice(1)
    .flatMap((box, i) => (box.left < boxes[i]!.right - 0.5 ? [`${boxes[i]!.name} overlaps ${box.name} by ${Math.round(boxes[i]!.right - box.left)} px`] : []));
  const beyond = boxes.at(-1)!.right - (bar.getBoundingClientRect().right - 12);
  if (beyond > 0.5) faults.push(`${boxes.at(-1)!.name} ends ${Math.round(beyond)} px into the padding`);
  return faults;
});
