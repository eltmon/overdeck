/** Every desktop page a browser test can open, and a loop that opens several at once (PAN-8432, PAN-8430). */
import { tabPage, TABS } from './tab-pages.js';
import { SIMPLE_PAGES, THEME_PAGES, type ThemePage } from './theme-pages.js';

export const DESKTOP_PAGES: readonly ThemePage[] = [
  // The phone pages have another layout and their own ticket (PAN-8435).
  ...THEME_PAGES.filter(({ id }) => !id.startsWith('phone')),
  ...SIMPLE_PAGES,
  // `/workspace` without an id has no content.
  ...TABS.filter(({ id }) => id !== 'tab-workspace'),
  tabPage('bots-items', '/bots?view=items'),
  tabPage('bots-rooms', '/bots?view=rooms'),
];
const AT_ONCE = 6;

/** Runs `check` on every desktop page, six at a time, because a page mostly waits while it loads. */
export async function onEveryDesktopPage(check: (page: ThemePage) => Promise<void>): Promise<void> {
  const waiting = [...DESKTOP_PAGES];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) await check(next);
  }));
}
