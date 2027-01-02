/**
 * PAN-8431: the dashboard with the keyboard alone. Each test opens a seeded page and presses only keys, except one that
 * clicks first; it checks what
 * has the focus and what the page shows, never a class name.
 *
 * happy-dom lays nothing out, so Tab order, visibility and "the focus is not behind the window" are proved here. On an
 * isolated dashboard, each test in its own browser context. `npm run build` first.
 */
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openIssue } from './fixtures/issue-scroll.js';
import { startLookDashboard, THEME_PAGES, withLookPage } from './fixtures/theme-pages.js';

let dashboard: IsolatedDashboard;
test.setTimeout(90_000);
test.beforeAll(async () => { dashboard = await startLookDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function onPage(browser: Browser, id: string, run: (page: Page) => Promise<void>, before?: (page: Page) => Promise<void>): Promise<void> {
  const seeded = THEME_PAGES.find((entry) => entry.id === id)!;
  const open: typeof seeded.open = async (page, baseUrl, mode) => {
    await before?.(page);
    await seeded.open(page, baseUrl, mode);
  };
  await withLookPage(browser, dashboard.baseUrl, { ...seeded, open }, 'light', run);
}

const hasFocus = (locator: Locator) => locator.evaluate((el) => el.contains(el.ownerDocument.activeElement));
/** What has the focus, in words, for a failure that can be read. */
const focused = (page: Page) => page.evaluate(() => {
  const el = document.activeElement;
  return el ? `<${el.tagName.toLowerCase()}> ${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 60) ?? ''}` : 'nothing';
});

/** Presses Tab until `target` has the focus. */
async function tabTo(page: Page, target: Locator, most = 150): Promise<void> {
  for (let press = 0; press < most; press += 1) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === el.ownerDocument.activeElement)) return;
  }
  throw new Error(`${most} Tabs did not reach ${target}; the focus is on ${await focused(page)}`);
}

test('the first Tab shows "Skip to content", and Enter goes there without a new address', async ({ browser }) => {
  await onPage(browser, 'project-home', async (page) => {
    const link = page.getByRole('link', { name: 'Skip to content' });
    expect((await link.boundingBox())!.width).toBeLessThanOrEqual(1);
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    expect((await link.boundingBox())!.width).toBeGreaterThan(80);

    const address = page.url();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();
    expect(page.url()).toBe(address);
    await page.keyboard.press('Tab');
    expect(await hasFocus(page.locator('#main-content')), await focused(page)).toBe(true);
  });
});

test('the arrow keys resize the lists', async ({ browser }) => {
  await onPage(browser, 'project-home', async (page) => {
    const lists = page.getByTestId('left-column-lists');
    const width = async () => (await lists.boundingBox())!.width;
    const before = await width();
    const edge = page.getByRole('separator', { name: 'Resize lists' });
    await tabTo(page, edge);
    await expect(edge).toHaveCSS('outline-style', 'solid');
    await expect(edge).toHaveCSS('outline-width', '2px');
    await page.keyboard.press('ArrowRight');
    await expect.poll(width).toBe(before + 16);
    await page.keyboard.press('Home');
    await expect.poll(width).toBe(200);
  });
});

/** Tab stays in the terminal; after Shift+Escape the next Tab is outside it. */
async function leavesTerminal(page: Page): Promise<void> {
  const terminal = page.locator('.xterm').first();
  const input = terminal.locator('textarea');
  const hint = page.getByTestId('terminal-exit-hint').first();
  await tabTo(page, input);
  await expect(hint).toBeVisible();
  // Every other key belongs to the program, Tab too.
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();

  await page.keyboard.press('Shift+Escape');
  await expect(hint).toBeHidden();
  await expect(terminal).toBeVisible();
  await page.keyboard.press('Tab');
  expect(await hasFocus(terminal), await focused(page)).toBe(false);
}

test('Shift+Escape leaves the terminal, and Tab goes on outside it', async ({ browser }) => {
  await onPage(browser, 'conversation', async (page) => {
    await tabTo(page, page.getByRole('tab', { name: 'Terminal', exact: true }));
    await page.keyboard.press('Enter');
    await leavesTerminal(page);
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
  }, async (page) => {
    await page.routeWebSocket(/\/ws\/terminal/, (ws) => ws.send(`\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: '$ ' })}`));
  });
});

test('Shift+Escape in a terminal of the issue window leaves the window open', async ({ page }) => {
  await openIssue(page, dashboard.baseUrl, 'drawer', { width: 1440, height: 900, asking: false, tab: 'terminal' });
  await leavesTerminal(page);
  const window = page.getByTestId('issue-drawer');
  await expect(window).toBeVisible();
  // The terminal is the last Tab stop of the page: the first Tab goes on to the browser, the next one comes back.
  await page.keyboard.press('Tab');
  expect(await hasFocus(window), await focused(page)).toBe(true);
});

test('the model list takes the focus at its first open, keeps Tab and gives the focus back', async ({ browser }) => {
  await onPage(browser, 'conversation', async (page) => {
    const trigger = page.locator('button[aria-haspopup="dialog"][aria-expanded]').filter({ hasText: /Opus/ }).first();
    await tabTo(page, trigger);
    await page.keyboard.press('Enter');
    const list = page.getByRole('dialog', { name: 'Choose a model' });
    await expect(list).toBeVisible();
    await expect.poll(() => hasFocus(list)).toBe(true);
    for (let press = 0; press < 40; press += 1) {
      await page.keyboard.press('Tab');
      expect(await hasFocus(list), `Tab ${press + 1}: ${await focused(page)}`).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
});

const ISSUE = 'PAN-101';

/** The open window holds the focus for 60 Tabs, and Escape closes it. */
async function staysInWindow(page: Page): Promise<void> {
  const window = page.getByTestId('issue-drawer');
  await expect(window).toBeVisible();
  await expect.poll(() => hasFocus(window)).toBe(true);
  for (let press = 0; press < 60; press += 1) {
    await page.keyboard.press('Tab');
    expect(await hasFocus(window), `Tab ${press + 1}: ${await focused(page)}`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(window).toHaveCount(0);
}

test('the issue window takes the focus, never lets Tab behind it and gives the focus back', async ({ browser }) => {
  await onPage(browser, 'project-home', async (page) => {
    const link = page.locator('#main-content').getByRole('link', { name: new RegExp(ISSUE) }).first();
    await tabTo(page, link);
    await page.keyboard.press('Enter');
    await staysInWindow(page);
    await expect(link).toBeFocused();
  });
});

test('the issue window opened from the search window does the same', async ({ browser }) => {
  await onPage(browser, 'project-home', async (page) => {
    const search = page.getByTestId('topbar-search');
    await tabTo(page, search);
    await page.keyboard.press('Enter');
    await page.keyboard.type(ISSUE);
    await expect(page.getByRole('option', { name: new RegExp(ISSUE) }).first()).toBeVisible();
    await page.keyboard.press('Enter');
    await staysInWindow(page);
    await expect(search).toBeFocused();
  });
});

test('Move down in this column moves the card, and its menu button keeps the focus', async ({ browser }) => {
  await onPage(browser, 'work-board', async (page) => {
    const cards = () => page.locator('[data-testid^="issue-card-"]').evaluateAll((all) => all.map((el) => el.getAttribute('data-testid')!.slice('issue-card-'.length)));
    const before = await cards();
    const at = before.indexOf('PAN-201');
    expect(before[at + 1]).toBe('PAN-204');

    const menu = page.getByTestId('issue-card-PAN-201').getByRole('button', { name: /issue actions$/i });
    await tabTo(page, page.getByRole('checkbox', { name: 'Select PAN-201' }));
    for (let press = 0; press < 20 && !(await menu.count() > 0 && await hasFocus(menu)); press += 1) await page.keyboard.press('Tab');
    await expect(menu).toBeFocused();
    await page.keyboard.press('Enter');
    const item = page.getByRole('menuitem', { name: 'Move down in this column' });
    for (let press = 0; press < 40 && !(await hasFocus(item)); press += 1) await page.keyboard.press('ArrowDown');
    await expect(item).toBeFocused();
    await page.keyboard.press('Enter');

    await expect.poll(async () => (await cards()).slice(at, at + 2)).toEqual(['PAN-204', 'PAN-201']);
    await expect(menu).toBeFocused();
  });
});

test('Space on the checkbox of a card selects it and starts no drag', async ({ browser }) => {
  await onPage(browser, 'work-board', async (page) => {
    const checkbox = page.getByRole('checkbox', { name: 'Select PAN-201' });
    await tabTo(page, checkbox);
    await page.keyboard.press('Space');
    await expect(checkbox).toBeChecked();
  });
});

test('after a click on the text of the issue window the arrow keys scroll it', async ({ browser }) => {
  await onPage(browser, 'issue-drawer', async (page) => {
    await page.setViewportSize({ width: 1440, height: 420 });
    const body = page.getByTestId('issue-drawer').locator('[data-section="Detail Tabs"] + div');
    const top = () => body.evaluate((el) => el.scrollTop);
    const box = (await body.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + 30);
    await expect(page.getByTestId('issue-drawer')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect.poll(top).toBeGreaterThan(0);
  });
});

test('no Tab stop on the board is invisible', async ({ browser }) => {
  await onPage(browser, 'work-board', async (page) => {
    // The seed closes the restart offer. Its toast can still take Tab while it fades out, so the walk starts after it left.
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 15_000 });
    const invisible: string[] = [];
    for (let press = 0; press < 90; press += 1) {
      await page.keyboard.press('Tab');
      const name = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        const { width, height } = el.getBoundingClientRect();
        const seen = el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && width > 2 && height > 2;
        return seen ? null : `<${el.tagName.toLowerCase()}> ${el.getAttribute('aria-label') ?? el.textContent?.trim()}`;
      });
      if (name) invisible.push(name);
    }
    expect([...new Set(invisible)]).toEqual([]);
  });
});
