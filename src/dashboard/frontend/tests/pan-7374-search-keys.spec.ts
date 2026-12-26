/**
 * PAN-7374 — keys typed after Ctrl+K go to the search, also while the palette's
 * code loads. Before the fix they landed in the Home composer, where Enter
 * starts a paid conversation.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). `npm run build` first: the fixture
 * serves the built frontend from `dist`. Every test answers
 * `POST /api/conversations` itself, so no run can start a real conversation.
 *
 * Seeding is the one pan-6033-home-sheet.spec.ts uses: a snapshot cache with one
 * issue, and `/ws/rpc` closed so a real, empty bootstrap never replaces it.
 */

import { test, expect, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);
// A service worker would answer for the held chunks and bypass page.route.
test.use({ serviceWorkers: 'block' });

const NOW = Date.now();
const ISSUE_ID = 'PAN-9131';
const PALETTE_CHUNK = '**/assets/CommandPalette-*.js';
const ENTRY_SCRIPT = '**/assets/index-*.js';
const SEARCH_PLACEHOLDER = 'Search commands, issues, conversations, memory…';

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    agents: [],
    issues: [{
      id: ISSUE_ID, identifier: ISSUE_ID, title: 'Release notes for v0.94', status: 'In Progress',
      priority: 2, labels: [], url: '', state: 'in_progress', createdAt: new Date(NOW - 3_600_000).toISOString(),
    }],
  } as unknown as DashboardSnapshot;
}

const PREREQUISITES = {
  platform: 'linux',
  allRequiredFound: true,
  checks: [
    { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
  ],
  auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null },
  memory: { availableGb: 31.2, warnGb: 4, low: false },
};

/** Seeds the page and returns the bodies of every attempted conversation start. */
async function installFixtures(page: Page): Promise<unknown[]> {
  const started: unknown[] = [];
  const cacheEntry = { data: buildSnapshot(), timestamp: new Date(NOW).toISOString() };
  await page.addInitScript((entry) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
  }, cacheEntry);
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: PREREQUISITES }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({
    json: [{ key: 'overdeck', name: 'overdeck', path: '/home/user/Projects/overdeck' }],
  }));
  // Empty search legs, so "No results" does not depend on the isolated server's indexes.
  await page.route('**/api/palette/search*', (route) => route.fulfill({ json: { memory: [], observations: [], summaries: [], conversations: [] } }));
  await page.route('**/api/fleet/search*', (route) => route.fulfill({ json: { machines: [] } }));
  await page.route('**/api/conversations', (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    started.push(route.request().postDataJSON());
    return route.fulfill({ status: 500, json: { error: 'no conversation starts in this spec' } });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  return started;
}

/** Holds every request that matches `pattern` until `release()` is called. */
async function holdRequests(page: Page, pattern: string): Promise<{ release: () => void; held: () => number }> {
  let count = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(pattern, async (route) => {
    count += 1;
    await gate;
    await route.continue();
  });
  return { release, held: () => count };
}

const composer = (page: Page) => page.getByTestId('home-composer-input');
const palette = (page: Page) => page.getByRole('dialog', { name: 'Command palette' });
const searchInput = (page: Page) => page.getByPlaceholder(SEARCH_PLACEHOLDER);
const selectedRow = (page: Page) => page.locator('[cmdk-item][data-selected="true"]');

async function openHome(page: Page): Promise<void> {
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(composer(page)).toBeFocused({ timeout: 20_000 });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test('keys typed while the palette loads stay in the search', async ({ page }) => {
  const started = await installFixtures(page);
  const chunk = await holdRequests(page, PALETTE_CHUNK);
  await openHome(page);

  await page.keyboard.press('Control+k');
  await expect.poll(chunk.held).toBeGreaterThan(0);
  await page.keyboard.type(ISSUE_ID);
  await page.keyboard.press('Enter');

  await expect(composer(page)).toHaveText('');
  await expect(searchInput(page)).toHaveValue(ISSUE_ID);
  expect(started).toEqual([]);

  chunk.release();
  await expect(selectedRow(page)).toContainText(ISSUE_ID);
  // The Enter pressed during loading is not replayed on the rows that arrived.
  await expect(palette(page)).toBeVisible();
  expect(page.url()).not.toContain(`issue=${ISSUE_ID}`);
  await expect(searchInput(page)).toHaveValue(ISSUE_ID);

  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`issue=${ISSUE_ID}`));
  expect(started).toEqual([]);
});

test('keys queued behind a blocked page stay in the search', async ({ page }) => {
  const started = await installFixtures(page);
  const chunk = await holdRequests(page, PALETTE_CHUNK);
  await openHome(page);
  const cdp = await page.context().newCDPSession(page);

  await page.evaluate(() => {
    setTimeout(() => {
      const end = performance.now() + 1_000;
      while (performance.now() < end) { /* block the main thread */ }
    }, 0);
  });
  // page.keyboard waits for each key, so it would pass on the broken code.
  // These CDP events are all queued while the page cannot run.
  const sends = [
    cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 2, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 }),
    cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 }),
  ];
  for (const char of ISSUE_ID) {
    sends.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: char, text: char, unmodifiedText: char }));
    sends.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: char }));
  }
  await Promise.all(sends);

  await expect(searchInput(page)).toHaveValue(ISSUE_ID);
  await expect(composer(page)).toHaveText('');
  expect(started).toEqual([]);
  chunk.release();
});

test('Enter without a selected row does nothing', async ({ page }) => {
  const started = await installFixtures(page);
  await openHome(page);

  await page.keyboard.press('Control+k');
  await expect(selectedRow(page)).toBeVisible();
  await page.keyboard.type('zzqqxxzz');
  await expect(page.getByText('No results for "zzqqxxzz"')).toBeVisible({ timeout: 20_000 });
  await page.keyboard.press('Enter');

  await expect(palette(page)).toBeVisible();
  await expect(searchInput(page)).toHaveValue('zzqqxxzz');
  await expect(composer(page)).toHaveText('');
  expect(started).toEqual([]);
});

/** A page whose app has not started: the entry script is held back. */
async function openBooting(page: Page, path = '/'): Promise<() => void> {
  const entry = await holdRequests(page, ENTRY_SCRIPT);
  // 'commit': DOMContentLoaded waits for the held module script.
  await page.goto(`${dashboard.baseUrl}${path}`, { waitUntil: 'commit' });
  await expect(page.getByText('Connecting to the dashboard…')).toBeVisible();
  await expect.poll(entry.held).toBeGreaterThan(0);
  return entry.release;
}

test('Ctrl+K before the app starts opens the search with the typed text', async ({ page }) => {
  const started = await installFixtures(page);
  const release = await openBooting(page);

  await page.keyboard.press('Control+k');
  await page.keyboard.type('PAN-');
  await page.keyboard.press('Enter');
  release();
  // The results have rendered, so the app's own input has taken over the box.
  await expect(selectedRow(page)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#pan-early-search')).toHaveCount(0);
  await page.keyboard.type('9131');

  await expect(searchInput(page)).toHaveValue(ISSUE_ID);
  await expect(selectedRow(page)).toContainText(ISSUE_ID);
  await expect(composer(page)).toHaveText('');
  expect(started).toEqual([]);
});

test('Ctrl+K while the stylesheets still load keeps the text', async ({ page }) => {
  const started = await installFixtures(page);
  const styles = await holdRequests(page, '**/assets/*.css');
  const release = await openBooting(page);
  await expect.poll(styles.held).toBeGreaterThan(0);

  await page.keyboard.press('Control+k');
  await page.keyboard.type(ISSUE_ID);
  await expect(page.locator('#pan-early-search input')).toHaveValue(ISSUE_ID);
  styles.release();
  release();

  await expect(selectedRow(page)).toContainText(ISSUE_ID, { timeout: 20_000 });
  await expect(searchInput(page)).toHaveValue(ISSUE_ID);
  await expect(composer(page)).toHaveText('');
  expect(started).toEqual([]);
});

test('Ctrl+K before the app starts, text after it', async ({ page }) => {
  const started = await installFixtures(page);
  const release = await openBooting(page);

  await page.keyboard.press('Control+k');
  release();
  await expect(composer(page)).toBeVisible({ timeout: 20_000 });
  await expect(palette(page)).toBeVisible();
  await page.keyboard.type(ISSUE_ID);

  await expect(searchInput(page)).toHaveValue(ISSUE_ID);
  await expect(composer(page)).toHaveText('');
  expect(started).toEqual([]);
});

// The phone and the member page have no palette, so nothing takes the box over.
for (const path of ['/m', '/team']) {
  test(`the early box does not stay on ${path}`, async ({ page }) => {
    await installFixtures(page);
    const release = await openBooting(page, path);
    await page.keyboard.press('Control+k');
    await expect(page.locator('#pan-early-search')).toBeVisible();

    release();

    await expect(page.locator('#pan-early-search')).toHaveCount(0, { timeout: 20_000 });
  });
}


test('a page left idle opens the palette without a request', async ({ page }) => {
  await installFixtures(page);
  let requests = 0;
  page.on('request', (request) => {
    if (/\/assets\/CommandPalette-[^/]*\.js$/.test(request.url())) requests += 1;
  });
  const loaded = page.waitForResponse(/\/assets\/CommandPalette-[^/]*\.js$/, { timeout: 30_000 });
  await openHome(page);
  await loaded;
  await page.route(PALETTE_CHUNK, (route) => route.abort());

  await page.keyboard.press('Control+k');
  await page.keyboard.type(ISSUE_ID);

  await expect(selectedRow(page)).toContainText(ISSUE_ID);
  expect(requests).toBe(1);
});
