/**
 * PAN-7112 WI-3: Usage fits its page in Limits, Cost and Tokens (FR-1), every row keeps its name and
 * its figure, and the header's menus open inside the page (FR-4).
 *
 * The server data is that of tests/pan-6056-usage-page.spec.ts. The spend answer is stretched on the
 * way (five-digit costs, a long model and project name) and the snapshot gives an issue a long title,
 * because short values fit anywhere. `npm run build` first.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { PAGE_WIDTHS, SWEEP_VIEWPORT, setPageWidth, sweepPage } from './fixtures/page-sweep.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(180_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURE_ANCHOR = Date.parse('2026-12-05T12:00:00.000Z');
const WIDTHS = [...PAGE_WIDTHS, 640, 768, 900] as const;
const ISO = new Date().toISOString();
const LONG_MODEL = 'some-provider/a-model-with-a-very-long-identifier-2026-12-01-preview';
const LONG_PROJECT = 'a-project-with-a-very-long-registered-name-that-does-not-fit';
const LONG_TITLE = 'Usage rows keep their name and their cost at every width of the page, also beside both side panels';

let dashboard: IsolatedDashboard;
let scratch: string;

test.beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), 'pan-7112-usage-'));
  const costs = path.join(scratch, 'home', '.overdeck', 'costs');
  mkdirSync(costs, { recursive: true });
  const shift = Date.now() - 6 * 60 * 60 * 1000 - FIXTURE_ANCHOR;
  const lines = readFileSync(path.join(REPO_ROOT, 'tests/fixtures/usage/events.jsonl'), 'utf8').trim().split('\n').map((line) => {
    const event = JSON.parse(line) as { ts?: string };
    if (event.ts) event.ts = new Date(Date.parse(event.ts) + shift).toISOString();
    return JSON.stringify(event);
  });
  writeFileSync(path.join(costs, 'events.jsonl'), lines.join('\n') + '\n');
  const planUsage = path.join(scratch, 'plan-usage');
  mkdirSync(planUsage, { recursive: true });
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'tests/fixtures/plan-usage/generate.mjs'), planUsage]);
  dashboard = await startIsolatedDashboard({
    env: { HOME: path.join(scratch, 'home'), OVERDECK_PLAN_USAGE_FIXTURE: path.join(planUsage, 'pooled.json') },
  });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/** Every cost in the answer times 1000, and long names for one model and one project. */
function stretch(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((entry) => stretch(entry, key));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name.replace('future-model-x', LONG_MODEL), stretch(entry, name)]));
  }
  if (typeof value === 'number' && /cost|savings/i.test(key) && key !== 'costLevel') return value * 1000;
  if (value === 'future-model-x') return LONG_MODEL;
  return value;
}

async function openUsage(page: Page, metric: 'limits' | 'cost' | 'tokens'): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck.ui.planUsage', JSON.stringify({ unit: 'used', mode: 'compact', hidden: [] }));
  });
  if (metric !== 'limits') {
    // The issue titles come from the store. Limits needs the server's own snapshot instead.
    const issue = { id: 'PAN-101', identifier: 'PAN-101', title: LONG_TITLE, status: 'Todo', state: 'todo', priority: 2, labels: [], url: 'https://example.com/101', createdAt: ISO, updatedAt: ISO };
    await page.addInitScript((entry) => localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry)), {
      data: { sequence: 1, timestamp: ISO, agents: [], specialists: [], derivedIssueStates: [], backendPanes: [], issues: [issue] },
      timestamp: ISO, issuesStripped: false,
    });
    await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  }
  await page.route('**/api/usage/spend*', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const body = stretch(fetched.body) as { breakdowns: { project: Array<{ project: string }> }; sessions: Array<{ project: string }> };
    body.breakdowns.project[0].project = LONG_PROJECT;
    body.sessions[0].project = LONG_PROJECT;
    await route.fulfill({ response: fetched.response, json: body });
  });
  await page.goto(`${dashboard.baseUrl}/usage?metric=${metric}&period=30d`);
  await setPageWidth(page, 1656);
  await expect(page.getByTestId('usage-page')).toBeVisible({ timeout: 30_000 });
}

const recentRows = (page: Page) => page.getByTestId('usage-recent-sessions').locator('[data-testid^="session-"]');

/** FR-4: every row shows a name and a figure, both inside the page, and the name is wide enough to read. */
async function expectNameAndFigure(rows: Locator, name: RegExp, figure: RegExp): Promise<void> {
  const problems = await rows.evaluateAll((list, [nameSource, figureSource]) => {
    const right = document.querySelector('main')!.getBoundingClientRect().right;
    return list.flatMap((row) => {
      const shown = [...row.children].filter((cell) => cell.getClientRects().length > 0 && (cell.textContent ?? '').trim() !== '');
      return [['name', nameSource], ['figure', figureSource]].flatMap(([what, source]) => {
        const cell = shown.find((candidate) => new RegExp(source).test(candidate.textContent ?? ''));
        if (!cell) return [`${row.textContent}: no ${what}`];
        const box = cell.getBoundingClientRect();
        return box.right > right + 1 || box.width < 60 ? [`${row.textContent}: the ${what} is ${box.width} px and ends at ${box.right}`] : [];
      });
    });
  }, [name.source, figure.source] as const);
  expect(problems).toEqual([]);
}

test('Limits sweeps clean', async ({ page }) => {
  await openUsage(page, 'limits');
  const session = page.getByTestId('limits-section-claude').getByTestId('limit-card-session');
  await expect(session.locator('[data-testid^="pool-segment-"]')).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByTestId('limits-section-codex')).toBeVisible();
  expect(await sweepPage(page, WIDTHS)).toEqual([]);
});

const COST = /[$][\d,.]+/;
for (const [tab, rows, name] of [
  ['Model', '[data-testid^="breakdown-model-"]', /claude|gpt|glm|some-provider/],
  ['Project', '[data-testid^="breakdown-project-"]', /[a-z]{3}/i],
  ['Issue', '[data-testid^="breakdown-issue-"]', /PAN-|MIN-|[a-z]{3}/i],
  ['Day', '.list-row', /[A-Z][a-z]{2} \d/],
] as const) {
  test(`Cost sweeps clean with the ${tab} breakdown, and each row keeps its name and cost`, async ({ page }) => {
    await openUsage(page, 'cost');
    const breakdown = page.getByTestId('usage-breakdown');
    await breakdown.getByRole('tab', { name: tab }).click();
    const list = breakdown.locator(rows);
    await expect(list.first()).toBeVisible({ timeout: 30_000 });
    expect(await list.count()).toBeGreaterThan(tab === 'Project' ? 0 : 2);
    expect(await recentRows(page).count()).toBeGreaterThan(5);
    if (tab === 'Issue') await expect(list.filter({ hasText: LONG_TITLE })).toHaveCount(1);
    if (tab === 'Model') await expect(list.filter({ hasText: LONG_MODEL })).toHaveCount(1);
    if (tab === 'Project') await expect(list.filter({ hasText: LONG_PROJECT })).toHaveCount(1);

    expect(await sweepPage(page, WIDTHS)).toEqual([]);
    for (const width of [736, 640, 480, 360]) {
      await setPageWidth(page, width);
      await expectNameAndFigure(list, name, COST);
      await expectNameAndFigure(recentRows(page), /claude|gpt|glm|some-provider/, COST);
    }
  });
}

test('Tokens sweeps clean', async ({ page }) => {
  await openUsage(page, 'tokens');
  await expect(page.getByRole('img', { name: 'Daily processed tokens' })).toBeVisible({ timeout: 30_000 });
  const models = page.getByTestId('usage-breakdown').locator('[data-testid^="breakdown-model-"]');
  expect(await models.count()).toBeGreaterThan(2);
  expect(await sweepPage(page, WIDTHS)).toEqual([]);
  await setPageWidth(page, 360);
  await expectNameAndFigure(models, /claude|gpt|glm|some-provider/, /\d[KMB]\*?$/);
});

test('from 976 px the tables show every column', async ({ page }) => {
  await openUsage(page, 'cost');
  await expect(recentRows(page).first()).toBeVisible({ timeout: 30_000 });
  const shownCells = (row: Locator) => row.evaluate((el) => [...el.children].filter((cell) => cell.getBoundingClientRect().width >= 24).length);
  for (const width of [976, 1656]) {
    await setPageWidth(page, width);
    await expect.poll(() => shownCells(recentRows(page).first()), { message: `sessions at ${width} px` }).toBe(8);
    expect(await shownCells(page.getByTestId('usage-breakdown').locator('[data-testid^="breakdown-model-"]').first())).toBe(5);
  }
});

for (const [name, testId, item] of [
  ['machine', 'usage-machine-menu', 'Model prices'],
  ['provider', 'usage-provider-menu', 'OpenAI'],
] as const) {
  test(`the ${name} menu opens inside a narrow page`, async ({ page }) => {
    await openUsage(page, 'cost');
    await expect(recentRows(page).first()).toBeVisible({ timeout: 30_000 });
    await setPageWidth(page, 480);
    await page.getByTestId(testId).click();
    const menu = page.getByRole('menu');
    await expect(menu).toContainText(item);
    for (const width of [480, 360]) {
      expect(await sweepPage(page, [width])).toEqual([]);
      const { left, right, inside } = await menu.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const main = document.querySelector('main')!;
        const edge = main.getBoundingClientRect();
        return { left: box.left - edge.left, right: edge.right - box.right, inside: main.scrollWidth <= main.clientWidth + 1 };
      });
      expect(left, `${width} px`).toBeGreaterThanOrEqual(0);
      expect(right, `${width} px`).toBeGreaterThanOrEqual(0);
      expect(inside).toBe(true);
    }
  });
}
