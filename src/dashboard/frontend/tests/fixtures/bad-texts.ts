import type { Page } from '@playwright/test';

/** Texts that are cut at their own box, or whose lines lie over the lines of another text. */
export const badTexts = (page: Page, scope: string): Promise<string[]> => page.evaluate((selector) => {
  const found: { text: string; rects: DOMRect[] }[] = [];
  const bad: string[] = [];
  const top = document.querySelector(selector)!;
  const walk = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const text = node.textContent?.trim();
    const parent = node.parentElement;
    if (!text || !parent?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    if (parent.scrollWidth > parent.clientWidth + 1 && getComputedStyle(parent).overflowX !== 'visible') bad.push(`cut: ${text}`);
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()];
    if (rects.some((rect) => rect.right > innerWidth || rect.left < 0)) bad.push(`outside: ${text}`);
    for (const other of found) {
      if (rects.some((a) => other.rects.some((b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 4 && b.top < a.bottom - 4))) bad.push(`over: ${text} / ${other.text}`);
    }
    found.push({ text, rects });
  }
  return bad;
}, scope);
