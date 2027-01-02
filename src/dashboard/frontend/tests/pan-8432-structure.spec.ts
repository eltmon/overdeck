/**
 * PAN-8432: a screen reader jumps by area and by heading, so every desktop page has one main area, one
 * main heading and no skipped heading level. PAN-8428: it says the name of a field, so each has one. See docs/ACCESSIBILITY.md. `npm run build` first.
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { runAxe } from './fixtures/axe.js';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { tabPage, TABS } from './fixtures/tab-pages.js';
import { SIMPLE_PAGES, startLookDashboard, THEME_PAGES, waitForMainHeading, withLookPage, type ThemePage } from './fixtures/theme-pages.js';

const RULES = [
  'heading-order', 'landmark-one-main', 'landmark-main-is-top-level', 'landmark-no-duplicate-main', 'landmark-banner-is-top-level',
  'label', 'select-name', 'aria-input-field-name', 'aria-toggle-field-name',
];

const PAGES: ThemePage[] = [
  // The phone pages have another layout and their own ticket (PAN-8435).
  ...THEME_PAGES.filter(({ id }) => !id.startsWith('phone')),
  ...SIMPLE_PAGES,
  // `/workspace` without an id has no content.
  ...TABS.filter(({ id }) => id !== 'tab-workspace'),
  tabPage('bots-items', '/bots?view=items'),
  tabPage('bots-rooms', '/bots?view=rooms'),
];
const AT_ONCE = 6;

/** What is wrong with the structure of `page`, one message for each problem. */
async function problemsOf(id: string, page: Page): Promise<string[]> {
  const found: string[] = [];
  const mains = await page.getByRole('main').count();
  if (mains !== 1) found.push(`${id}: ${mains} main areas, not 1`);
  const titles = await page.getByRole('heading', { level: 1 }).allTextContents();
  if (titles.length !== 1) found.push(`${id}: ${titles.length} level 1 headings, not 1: ${titles.join(' | ')}`);
  for (const { rule, nodes } of await runAxe(page, { rules: RULES })) {
    found.push(`${id}: ${rule}: ${nodes.map(({ target, html }) => `${target} ${html}`).join('\n    ')}`);
  }
  return found;
}

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startLookDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function check(browser: Browser, page: ThemePage): Promise<string[]> {
  let found: string[] = [];
  await withLookPage(browser, dashboard.baseUrl, page, 'light', async (opened) => { found = await problemsOf(page.id, opened); });
  return found;
}

test('every desktop page has one main area, one main heading, no skipped level and a name for every field', async ({ browser }) => {
  test.setTimeout(90_000);
  const waiting = [...PAGES];
  const found: string[] = [];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) found.push(...await check(browser, next));
  }));
  expect(found.join('\n')).toBe('');
});

test('a second main area, a skipped level and a list without a name are reported with the page and the rule', async ({ page }) => {
  await page.setContent('<html lang="en"><title>x</title><main><h1>Probe</h1><h3>Skipped</h3><select><option>One</option></select></main><main>Second</main></html>');
  const found = (await problemsOf('probe', page)).join('\n');
  expect(found).toContain('probe: 2 main areas, not 1');
  expect(found).toContain('probe: landmark-no-duplicate-main');
  expect(found).toContain('probe: heading-order');
  expect(found).toContain('probe: select-name');
});

test('a heading that comes late is counted, because the page is read only then', async ({ browser }) => {
  const late: ThemePage = {
    id: 'late', viewport: { width: 1280, height: 720 },
    open: (page) => page.setContent(`<html lang="en"><title>x</title><main></main>
      <script>setTimeout(() => document.querySelector('main').innerHTML = '<h1>Late</h1>', 500)</script>`),
  };
  expect(await check(browser, late)).toEqual([]);
});

test('no main heading and two of them are reported after the wait', async ({ page }) => {
  await page.setContent('<html lang="en"><title>x</title><main></main>');
  await waitForMainHeading(page, 100);
  expect((await problemsOf('none', page)).join('\n')).toBe('none: 0 level 1 headings, not 1: ');
  await page.setContent('<html lang="en"><title>x</title><main><h1>One</h1><h1>Two</h1></main>');
  await waitForMainHeading(page);
  expect((await problemsOf('two', page)).join('\n')).toBe('two: 2 level 1 headings, not 1: One | Two');
});
