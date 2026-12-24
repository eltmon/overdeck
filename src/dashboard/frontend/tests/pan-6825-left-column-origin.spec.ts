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
  // column at its 264 px default (PAN-6825 review finding).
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

const HEADER_TESTIDS = [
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
  await expect.poll(() => page.getByTestId('left-column').evaluate((el) => el.getBoundingClientRect().width)).toBe(width);
  const pane = page.getByTestId('left-column-conversations');
  // Proves the list actually scrolls at this width, so the clientWidth check below isn't vacuous.
  await expect.poll(() => pane.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

  // AC-1: no horizontal overflow of the section itself. The whole left
  // column overflows by 4 px for an unrelated reason, so this checks the
  // section, not the column.
  await expect.poll(() => section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  // AC-2: every header button and the sort select renders inside the
  // section's box and is less than 30 px high.
  const sectionBox = await section.evaluate((el) => el.getBoundingClientRect());
  for (const testId of HEADER_TESTIDS) {
    const box = await page.getByTestId(testId).evaluate((el) => el.getBoundingClientRect());
    expect(box.height).toBeLessThan(30);
    expect(box.left).toBeGreaterThanOrEqual(sectionBox.left - 1);
    expect(box.right).toBeLessThanOrEqual(sectionBox.right + 1);
  }
  const tabAll = page.getByRole('button', { name: 'All', exact: true });
  const tabFavorites = page.getByRole('button', { name: /^Favorites/ });
  const sortSelect = page.getByRole('combobox', { name: 'Sort conversations' });
  for (const locator of [tabAll, tabFavorites, sortSelect]) {
    const box = await locator.evaluate((el) => el.getBoundingClientRect());
    expect(box.height).toBeLessThan(30);
    expect(box.left).toBeGreaterThanOrEqual(sectionBox.left - 1);
    expect(box.right).toBeLessThanOrEqual(sectionBox.right + 1);
  }
}

/** The pane's own scroll position can drift from 0 as the virtualized list settles; reset it for a representative screenshot. */
async function screenshotLeftColumn(page: Page, path: string) {
  await page.getByTestId('left-column-conversations').evaluate((el) => { el.scrollTop = 0; });
  await page.getByTestId('left-column').screenshot({ path });
}

test.describe('PAN-6825 left column header fits at 240 px', () => {
  for (const width of [264, 240]) {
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
        await expect(page.getByTestId('left-column').getByTestId('new-conversation-summary')).toHaveText(/^No project/);
        await screenshotLeftColumn(page, `${screenshots}no-project-${width}.png`);
      } finally {
        await context.close();
      }
    });
  }
});
