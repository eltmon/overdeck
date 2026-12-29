/**
 * PAN-7060: sets the routed page's own width inside a much wider window and lists what overflows.
 * That is the worst case for a page beside the side panels: every window breakpoint still matches
 * the wide window, so a layout chosen from the window shows up here.
 */
import { expect, type Page } from '@playwright/test';

export const PAGE_WIDTHS = [1656, 976, 736, 480, 375, 360] as const;
export const SWEEP_VIEWPORT = { width: 2256, height: 1100 } as const;

export async function setPageWidth(page: Page, width: number): Promise<void> {
  await page.evaluate(async (px) => {
    const main = document.querySelector<HTMLElement>('main')!;
    main.style.flex = 'none';
    main.style.width = `${px}px`;
    // Two frames, so a ResizeObserver has measured the new width.
    for (let i = 0; i < 2; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
  }, width);
}

/** Problems inside the root at its current width; empty when it fits. Runs inside page.evaluate, so it must be self-contained. */
export function pageProblems(rootSelector = 'main'): string[] {
  const root = document.querySelector(rootSelector);
  if (!root) return [`no element matches "${rootSelector}"`];
  const found: string[] = [];
  const name = (el: Element) => {
    const testId = el.getAttribute('data-testid');
    if (testId) return testId;
    return `<${el.tagName.toLowerCase()} ${el.className.toString().slice(0, 60)}>`;
  };
  // Rule 6: an ancestor that hides overflow and is 2 px wide or less is a collapsed hover group.
  const inCollapsedGroup = (el: Element) => {
    for (let ancestor = el.parentElement; ancestor && ancestor !== root.parentElement; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      const hides = style.overflow === 'hidden' || style.overflowX === 'hidden' || style.overflow === 'clip' || style.overflowX === 'clip';
      if (hides && ancestor.getBoundingClientRect().width <= 2) return true;
    }
    return false;
  };
  const rootRect = root.getBoundingClientRect();
  for (const el of root.querySelectorAll('*')) {
    if (el instanceof SVGElement) continue;
    if (el.tagName === 'INPUT') continue;
    if (el.closest('.monaco-editor') || el.closest('.xterm')) continue;
    if (el.getClientRects().length === 0) continue;
    const style = getComputedStyle(el);
    const scrollDiff = el.scrollWidth - el.clientWidth;
    // Rule 2: sideways scroll.
    if (scrollDiff > 1 && el.clientWidth > 2 && (style.overflowX === 'auto' || style.overflowX === 'scroll')) {
      found.push(`${name(el)} scrolls sideways by ${scrollDiff} px`);
    }
    // Rule 3: clipped.
    if (
      scrollDiff > 1 &&
      el.clientWidth > 2 &&
      (style.overflowX === 'hidden' || style.overflowX === 'clip') &&
      style.textOverflow !== 'ellipsis' &&
      style.webkitLineClamp === 'none'
    ) {
      found.push(`${name(el)} clips by ${scrollDiff} px`);
    }
    // Rule 4: squeezed ellipsis text. A short word that is shown whole may be narrower than 24 px (PAN-7606).
    if (style.textOverflow === 'ellipsis' && (el.textContent ?? '').trim() !== '' && el.clientWidth < 24 && scrollDiff > 0 && !inCollapsedGroup(el)) {
      found.push(`${name(el)} text squeezed to ${el.clientWidth} px`);
    }
    // Rule 5: an interactive element ending outside the root.
    if (/^(BUTTON|A|SELECT)$/.test(el.tagName) || el.getAttribute('role') === 'tab') {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && !inCollapsedGroup(el) && (rect.left < rootRect.left - 1 || rect.right > rootRect.right + 1)) {
        found.push(`"${name(el)}" ends outside the page`);
      }
    }
  }
  return found;
}

/** Every problem at every width, each prefixed with the width. */
export async function sweepPage(page: Page, widths: readonly number[] = PAGE_WIDTHS): Promise<string[]> {
  const found: string[] = [];
  for (const width of widths) {
    await setPageWidth(page, width);
    let last: string[] = [];
    try {
      await expect.poll(async () => {
        last = await page.evaluate(pageProblems);
        return last;
      }, { timeout: 5000 }).toEqual([]);
    } catch {
      found.push(...last.map((problem) => `${width}: ${problem}`));
    }
  }
  return found;
}
