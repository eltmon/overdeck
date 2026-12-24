/**
 * PAN-7208: the token graph and tokens per minute in the top bar, in a real
 * browser. Vitest applies no layout and no media queries, so the widths, the
 * absence of motion and the colours are proven here.
 *
 * Runs against an isolated dashboard with its own temp `OVERDECK_HOME`;
 * `npm run build` first. The rate comes from real `cost_events` rows through the
 * real stream; only the conversation list is routed, so that a realistic number
 * of agents is at work. The six theme screenshots go to docs/screenshots/pan-7208.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openSeededHome } from './fixtures/project-home.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'screenshots', 'pan-7208');
const MINUTE = 60_000;

/** Repeats every five minutes, so the average over any five full minutes is 47,000. */
const OUTPUT_PER_MINUTE = [30_000, 55_000, 40_000, 70_000, 40_000];
const TITLES = ['Release notes draft', 'Calendar sync rollout', 'Theme contrast review'];
const CONVERSATIONS = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1,
  name: `rate-${i}`,
  tmuxSession: `conv-rate-${i}`,
  title: TITLES[i] ?? `Conversation ${i + 1}`,
  issueId: null,
  harness: 'claude-code',
  model: 'claude-opus-5-5',
  cwd: '/home/dev/work',
  status: 'active',
  isWorking: true,
  createdAt: new Date().toISOString(),
  lastAttachedAt: null,
  lastActivityAt: new Date().toISOString(),
}));

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  dashboard = await startIsolatedDashboard();
  // Rows for the minutes to come count once their minute is full, so the rate holds for the whole run.
  const now = Math.floor(Date.now() / MINUTE);
  const db = new DatabaseSync(path.join(dashboard.home, 'overdeck.db'));
  const insert = db.prepare(`INSERT INTO cost_events
    (ts, agent_id, session_type, provider, model, input, output, cache_read, cache_write, cost)
    VALUES (?, ?, 'conversation', ?, 'm', ?, ?, ?, ?, ?)`);
  db.exec('BEGIN');
  for (let minute = now - 30; minute <= now + 30; minute += 1) {
    const output = OUTPUT_PER_MINUTE[minute % OUTPUT_PER_MINUTE.length]!;
    [0.6, 0.3, 0.1].forEach((share, i) => {
      insert.run(minute * MINUTE + 1_000, `conv-rate-${i}`, i === 2 ? 'openai' : 'anthropic', 1_000, output * share, 1_500_000, 50_000, 0.2);
    });
  }
  db.exec('COMMIT');
  db.close();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

interface Look { design: 'ledger' | 'broadsheet' | 'blueprint'; mode: 'light' | 'dark' }

/** Opens the dashboard and waits until the first snapshot has arrived. */
async function open(page: Page, look: Look = { design: 'broadsheet', mode: 'dark' }): Promise<void> {
  await page.addInitScript(({ design, mode }) => {
    localStorage.setItem('overdeck.ui.designLanguage', design);
    localStorage.setItem('overdeck.ui.theme', mode);
    // An open Activity feed is an overlay at phone width and would cover the button.
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, look);
  // The server's own design language would replace the one under test.
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body } = fetched;
    await route.fulfill({ response, json: { ...body, ui: { ...body.ui, theme: look.design } } });
  });
  await page.route('**/api/conversations', (route) => (route.request().method() === 'GET'
    ? route.fulfill({ json: CONVERSATIONS })
    : route.fallback()));
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(trigger(page)).toHaveAttribute('aria-label', '12 agents working, 47k tokens per minute', { timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready);
}

const trigger = (page: Page) => page.getByTestId('agents-menu-trigger');
const graph = (page: Page) => trigger(page).getByTestId('token-rate-graph');
const value = (page: Page) => trigger(page).getByTestId('token-rate-value');
const card = (page: Page) => page.getByTestId('token-rate-card');

/** What is wrong with the top bar at this width. */
function topBarProblems(): string[] {
  const found: string[] = [];
  const bar = document.querySelector<HTMLElement>('[data-testid="topbar"]')!;
  if (bar.scrollWidth > bar.clientWidth) found.push(`the top bar scrolls sideways by ${bar.scrollWidth - bar.clientWidth} px`);
  const crumb = document.querySelector('[data-testid="topbar-crumb"]');
  const search = document.querySelector('[data-testid="topbar-search"]');
  if (!crumb || !search) return [...found, 'no crumb or no search box'];
  const [crumbBox, searchBox] = [crumb.getBoundingClientRect(), search.getBoundingClientRect()];
  if (crumbBox.right > searchBox.left + 0.5) found.push('the crumb runs under the search box');
  return found;
}

test('the graph goes first and then the number as the window narrows', async ({ page }) => {
  await open(page);
  for (const [width, showsGraph, showsNumber] of [
    [1440, true, true], [1280, true, true], [1279, false, true], [1100, false, true], [1099, false, false], [900, false, false],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect(graph(page), `graph at ${width}`).toBeVisible({ visible: showsGraph });
    await expect(value(page), `number at ${width}`).toBeVisible({ visible: showsNumber });
    await expect.poll(() => page.evaluate(topBarProblems), { message: `${width} px` }).toEqual([]);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(value(page)).toHaveText('47k/min');
  expect(await graph(page).boundingBox()).toMatchObject({ width: 48, height: 16 });
});

for (const leftColumn of ['open', 'collapsed'] as const) {
  test(`the breadcrumb of a project shows in full where the number and the graph first appear (left ${leftColumn})`, async ({ page }) => {
    await openSeededHome(page, dashboard.baseUrl, { theme: 'light', leftColumn });
    // The seeded Home has no stream, so put in the widest rate the bar shows.
    await value(page).evaluate((el) => { el.textContent = '999k/min'; });
    for (const width of [1280, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(value(page)).toBeVisible();
      await expect.poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="topbar-crumb"] span:not([aria-hidden])')]
        .filter((span) => span.scrollWidth > span.clientWidth)
        .map((span) => span.textContent)), { message: `cut at ${width} px` }).toEqual([]);
    }
  });
}

test('at phone width the opened menu shows the graph and the rate', async ({ page }) => {
  await open(page);
  await page.setViewportSize({ width: 375, height: 800 });
  await trigger(page).click();
  const menu = page.getByTestId('agents-menu');
  await expect(menu.getByTestId('token-rate-graph')).toBeVisible();
  await expect(menu.getByTestId('agents-menu-rate')).toHaveText('47k/min');
});

test('hover shows the card, a click opens the menu instead', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await trigger(page).hover();
  await expect(card(page)).toBeVisible();
  await expect(card(page)).toContainText('Release notes draft');
  await expect(card(page)).toContainText('API price, without a subscription');

  await trigger(page).click();
  await expect(page.getByTestId('agents-menu')).toBeVisible();
  await expect(card(page)).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('agents-menu')).toHaveCount(0);
  await expect(trigger(page)).toBeFocused();
  await expect(card(page)).toHaveCount(0);
});

/** Longer than the card's 300 ms open delay, so a card that opens by itself has had the time to. */
async function expectCardStaysClosed(page: Page): Promise<void> {
  const seen = await page.evaluate(() => new Promise<boolean>((resolve) => {
    const shown = () => document.querySelector('[data-testid="token-rate-card"]') !== null;
    const started = performance.now();
    const check = () => {
      if (shown()) resolve(true);
      else if (performance.now() - started > 600) resolve(false);
      else requestAnimationFrame(check);
    };
    check();
  }));
  expect(seen, 'the card opened by itself').toBe(false);
}

test.describe('after the menu closes the card waits for the next hover or focus', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
  });

  const menu = (page: Page) => page.getByTestId('agents-menu');

  test('a click elsewhere on the page', async ({ page }) => {
    await trigger(page).click();
    await expect(menu(page)).toBeVisible();
    await page.mouse.click(300, 860);
    await expect(menu(page)).toHaveCount(0);
    await expectCardStaysClosed(page);
  });

  test('Escape, then Tab away', async ({ page }) => {
    await trigger(page).focus();
    await expect(card(page)).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger(page)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(trigger(page)).not.toBeFocused();
    await expectCardStaysClosed(page);

    await page.keyboard.press('Shift+Tab');
    await expect(trigger(page)).toBeFocused();
    await expect(card(page)).toBeVisible();
  });

  test('Escape, then the pointer leaves sideways; a new hover opens it and the pointer can move onto it', async ({ page }) => {
    await trigger(page).hover();
    await expect(card(page)).toBeVisible();
    await trigger(page).click();
    await page.keyboard.press('Escape');
    await expect(menu(page)).toHaveCount(0);
    const box = (await trigger(page).boundingBox())!;
    await page.mouse.move(box.x - 60, box.y + box.height / 2, { steps: 8 });
    await expectCardStaysClosed(page);

    await trigger(page).hover();
    await expect(card(page)).toBeVisible();
    await card(page).hover();
    await expect(card(page)).toBeVisible();
  });
});

for (const reducedMotion of ['reduce', 'no-preference'] as const) {
  test(`nothing in the button moves (reduced motion: ${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    await expect(graph(page)).toHaveAttribute('data-state', 'active');
    expect(await trigger(page).evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
  });
}

for (const design of ['ledger', 'broadsheet', 'blueprint'] as const) {
  for (const mode of ['light', 'dark'] as const) {
    test(`the line is in the running blue in ${design}, ${mode}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, { design, mode });
      await expect(page.locator('html')).toHaveAttribute('data-theme', design);
      // The dot has the fill shade of the same state, `--state-live`; a thin line takes the text shade.
      // On the top bar that is `--chrome-live-foreground`: the same color, except on Blueprint's navy bar.
      const [line, runningBlue] = await graph(page).evaluate((svg) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--chrome-live-foreground)';
        document.body.append(probe);
        const expected = getComputedStyle(probe).color;
        probe.remove();
        return [getComputedStyle(svg).stroke, expected];
      });
      expect(line).toBe(runningBlue);

      await trigger(page).hover();
      await expect(card(page)).toBeVisible();
      const [button, details] = [(await trigger(page).boundingBox())!, (await card(page).boundingBox())!];
      const left = Math.min(button.x, details.x) - 24;
      const right = Math.max(button.x + button.width, details.x + details.width) + 24;
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `${design}-${mode}.png`),
        clip: { x: left, y: button.y - 12, width: right - left, height: details.y + details.height + 24 - (button.y - 12) },
      });
    });
  }
}
