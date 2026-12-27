/** PAN-6825. Run npm run build first. The isolated dashboard serves dist. */
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

// Headless Chromium hides scrollbars by default; without this an overflow
// check would pass on broken code because there is no scrollbar width to blow
// the layout's budget.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const screenshots = fileURLToPath(new URL('../test-results/pan-6825/', import.meta.url));
const project = { key: 'overdeck', name: 'Overdeck', path: '/workspaces/overdeck' };
/** Outside the registered project's path, so these rows are unscoped (the No project deck). */
const UNSCOPED_CWD = '/workspaces/unscoped-pan-6825';

function fixtureRows(cwdPrefix: string, idOffset: number) {
  const operatorRows = Array.from({ length: 40 }, (_, index) => ({
    id: idOffset + index + 1,
    name: `${cwdPrefix}-operator-${index + 1}`,
    title: `Operator conversation ${index + 1}`,
    tmuxSession: `conv-${cwdPrefix}-operator-${index + 1}`,
    status: 'ended',
    cwd: cwdPrefix === 'scoped' ? project.path : UNSCOPED_CWD,
    issueId: null,
    createdAt: new Date(Date.UTC(2026, 11, 1, 12, -index)).toISOString(),
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    startedBy: 'operator',
    isFavorited: index < 11,
  }));
  const agentRows = Array.from({ length: 14 }, (_, index) => ({
    id: idOffset + 100 + index + 1,
    name: `${cwdPrefix}-agent-row-${index + 1}`,
    title: `Agent conversation ${index + 1}`,
    tmuxSession: `conv-${cwdPrefix}-agent-row-${index + 1}`,
    status: 'ended',
    cwd: cwdPrefix === 'scoped' ? project.path : UNSCOPED_CWD,
    issueId: null,
    createdAt: new Date(Date.UTC(2026, 11, 1, 11, -index)).toISOString(),
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: false,
    startedBy: 'agent',
  }));
  return [...operatorRows, ...agentRows];
}

// Two independent sets of 40 operator (11 favorited) + 14 agent rows: one
// scoped to the registered project, one outside it (the No project deck), so
// each deck's list scrolls on its own data.
const conversations = [...fixtureRows('scoped', 0), ...fixtureRows('unscoped', 1000)];

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function openDeck(page: Page, deckPath: string, width: number) {
  await page.addInitScript(() => localStorage.setItem('overdeck:bots-hint-seen', '1'));
  // Must be set before the first navigation: an init script runs on the next
  // navigation, not retroactively, so setting it after page.goto leaves the
  // column at its default width (PAN-6825 review finding).
  await page.addInitScript((w) => localStorage.setItem('overdeck.ui.leftColumnWidth', String(w)), width);
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.goto(`${dashboard.baseUrl}${deckPath}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
}

/** The entries of the filter menu; until PAN-7480 they were three rows of switches. */
const FILTER_TESTIDS = [
  'conversation-scope-active',
  'conversation-scope-all',
  'conversation-deck-scope-project',
  'conversation-deck-scope-all',
  'conversation-origin-mine',
  'conversation-origin-agents',
  'conversation-origin-all',
] as const;

async function assertHeaderFits(page: Page, width: number) {
  const section = page.getByTestId('left-conversations');
  await expect(section).toBeVisible({ timeout: 30_000 });
  // The column must actually be at the width this case claims to test, or
  // every other assertion below is checking the wrong layout.
  await expect.poll(() => page.getByTestId('left-column-lists').evaluate((el) => el.getBoundingClientRect().width)).toBe(width);
  const pane = page.getByTestId('left-column-conversations');
  // Proves the list actually scrolls at this width, so the clientWidth check below isn't vacuous.
  await expect.poll(() => pane.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

  // AC-1: no horizontal overflow of the section itself. The resize handle
  // reaches 4 px over the column's edge, so this checks the section.
  await expect.poll(() => section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  // AC-2: every control renders inside the section's box, less than 30 px high, in one row.
  const sectionBox = await section.evaluate((el) => el.getBoundingClientRect());
  const tabAll = page.getByRole('button', { name: 'All', exact: true });
  const tabFavorites = page.getByRole('button', { name: /^Favorites/ });
  const sortSelect = page.getByRole('combobox', { name: 'Sort conversations' });
  const filter = page.getByTestId('conversations-filter');
  const middles: number[] = [];
  for (const locator of [tabAll, tabFavorites, sortSelect, filter]) {
    const box = await locator.evaluate((el) => el.getBoundingClientRect());
    expect(box.height).toBeLessThan(30);
    expect(box.left).toBeGreaterThanOrEqual(sectionBox.left - 1);
    expect(box.right).toBeLessThanOrEqual(sectionBox.right + 1);
    middles.push(box.top + box.height / 2);
  }
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(4);

  // The filter's menu is whole inside the window.
  await filter.click();
  for (const testId of FILTER_TESTIDS) await expect(page.getByTestId(testId)).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
}

/** The pane's own scroll position can drift from 0 as the virtualized list settles; reset it for a representative screenshot. */
async function screenshotLeftColumn(page: Page, path: string) {
  await page.getByTestId('left-column-conversations').evaluate((el) => { el.scrollTop = 0; });
  await page.getByTestId('left-column').screenshot({ path });
}

test.describe('PAN-6825 the conversation controls fit a narrow column', () => {
  for (const width of [264, 200]) {
    test(`fits with a project selected at ${width} px`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      try {
        const page = await context.newPage();
        await openDeck(page, `/command-deck/${project.name}`, width);
        await assertHeaderFits(page, width);
        await screenshotLeftColumn(page, `${screenshots}project-${width}.png`);
      } finally {
        await context.close();
      }
    });

    test(`fits with no project selected at ${width} px, and names No project (AC-3)`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      try {
        const page = await context.newPage();
        await openDeck(page, '/command-deck/__no-project__', width);
        await assertHeaderFits(page, width);
        await expect(page.getByTestId('left-column').getByTestId('new-conversation-button')).toHaveAttribute('title', /in No project/);
        await screenshotLeftColumn(page, `${screenshots}no-project-${width}.png`);
      } finally {
        await context.close();
      }
    });
  }
});
