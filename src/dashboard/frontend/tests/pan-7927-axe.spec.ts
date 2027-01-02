/**
 * PAN-7927: axe on the seeded pages. Every WCAG A and AA rule in one look, and the contrast rule in
 * all eight themes, light and dark, because a theme changes only colors. What the pages break today is
 * in scripts/a11y-baseline.txt; more than that fails. See docs/ACCESSIBILITY.md.
 */
import { DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';
import { expect, test, type Browser } from '@playwright/test';
import { aboveBaseline, checkBaseline, runAxe, type AxeFinding } from './fixtures/axe.js';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { setLook, SIMPLE_PAGES, startLookDashboard, THEME_PAGES, withLookPage, type ThemePage } from './fixtures/theme-pages.js';

test.describe.configure({ timeout: 120_000 });

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startLookDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

/** What is new on `themePage`, as messages. */
async function newProblems(browser: Browser, themePage: ThemePage): Promise<string[]> {
  const found: AxeFinding[] = [];
  await withLookPage(browser, dashboard.baseUrl, themePage, 'light', async (page) => {
    await setLook(page, 'ledger', false);
    found.push(...(await runAxe(page)).filter(({ rule }) => rule !== 'color-contrast'));
    for (const theme of DESIGN_LANGUAGE_IDS) {
      for (const mode of ['light', 'dark'] as const) {
        await setLook(page, theme, mode === 'dark');
        const contrast = await runAxe(page, { rules: ['color-contrast'] });
        found.push(...contrast.map((finding): AxeFinding => ({ ...finding, rule: `color-contrast@${theme}-${mode}` })));
      }
    }
  });
  return checkBaseline(themePage.id, found);
}

// Four pages at a time: a page needs up to 8 s until its connection sign stands still, and only waits meanwhile.
const PAGES = [...THEME_PAGES, ...SIMPLE_PAGES];
for (let first = 0; first < PAGES.length; first += 4) {
  const group = PAGES.slice(first, first + 4);
  test(`axe finds nothing new on ${group.map(({ id }) => id).join(', ')}`, async ({ browser }) => {
    const messages = await Promise.all(group.map((themePage) => newProblems(browser, themePage)));
    expect(messages.flat().join('\n'), 'more problems than scripts/a11y-baseline.txt allows').toBe('');
  });
}

test('a control without a name is reported with its rule, both counts and its selector', async ({ page }) => {
  await page.setContent('<html lang="en"><title>x</title><main><button id="nameless"></button></main></html>');
  const messages = aboveBaseline('probe', await runAxe(page), new Map());
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('probe: 1 × button-name (WCAG 4.1.2), 0 allowed');
  expect(messages[0]).toContain('#nameless');
});

test('a row with its own controls is measured by its title, and every other element by all of its words', async ({ page }) => {
  const row = (id: string, name: string) => `<div id="${id}" role="treeitem" tabindex="0" data-conversation-name="${id}" aria-label="${name}">
    <span data-testid="conversation-title">Keep the exported files</span> <span>$1.20</span> <span>5 min</span></div>`;
  await page.setContent(`<html lang="en"><title>x</title><main>
    <div role="tree" aria-label="Conversations">${row('titled', 'Unread. Keep the exported files, Working')}${row('untitled', 'Conversation 7, Working')}</div>
    <button id="other" aria-label="Keep the files"><span data-testid="conversation-title">Keep the exported files</span></button></main></html>`);
  const findings = await runAxe(page, { rules: ['label-content-name-mismatch'] });
  expect(findings.flatMap(({ nodes }) => nodes.map(({ target }) => target))).toEqual(['#untitled', '#other']);
  await page.locator('#untitled, #other').evaluateAll((elements) => elements.forEach((element) => element.remove()));
  expect(await runAxe(page, { rules: ['label-content-name-mismatch'] })).toEqual([]);
});
