import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { isGet, nextLoadResponse } from './fixtures/next-response.js';

test.setTimeout(120_000);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const ARTIFACT_DIR = path.join(REPO_ROOT, '.tmp', 'pan-6612');
const FIRST = 'pan-6612-first';
const SECOND = 'pan-6612-second';
const SECOND_ID = 661202;
const MESSAGE = 'The restored activity feed stays beside this conversation.';
const OPEN_KEY = 'overdeck.ui.sessionFeedSidebarOpen';
const WIDTH_KEY = 'overdeck.ui.sessionFeedSidebarWidth';

function conversations() {
  const createdAt = new Date().toISOString();
  return [
    { id: 661201, name: FIRST, tmuxSession: FIRST, status: 'ended', cwd: '/fixture/alpha', projectKey: 'alpha', issueId: null, createdAt, endedAt: null, lastAttachedAt: createdAt, sessionAlive: false, harness: 'codex', title: 'Alpha fixture conversation', messageCount: 1 },
    { id: SECOND_ID, name: SECOND, tmuxSession: SECOND, status: 'ended', cwd: '/fixture/beta', projectKey: 'beta', issueId: null, createdAt, endedAt: null, lastAttachedAt: createdAt, sessionAlive: false, harness: 'codex', title: 'Beta fixture conversation', messageCount: 1 },
  ];
}

async function installFixtures(page: Page) {
  const rows = conversations();
  const timestamp = new Date().toISOString();
  const snapshot = { sequence: 1, timestamp, specialists: [], backendPanes: [], derivedIssueStates: [], issues: [], agents: [] } as unknown as DashboardSnapshot;
  await page.addInitScript(({ data, at }) => {
    if (!localStorage.getItem('pan-snapshot-cache-v1')) localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data, timestamp: at }));
    if (!localStorage.getItem('overdeck.ui.lastProjectKey')) localStorage.setItem('overdeck.ui.lastProjectKey', 'alpha');
    // A left side of 264 px with its menu, so the feed fits beside the page at 1024 px (PAN-7480).
    localStorage.setItem('overdeck.ui.leftColumnWidth', '212');
  }, { data: snapshot, at: timestamp });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [
    { key: 'alpha', name: 'Alpha', path: '/fixture/alpha' },
    { key: 'beta', name: 'Beta', path: '/fixture/beta' },
  ] }));
  await page.route('**/api/activity/feed', (route) => route.fulfill({ json: { rows: [] } }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?project=*', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/session-trees?projects=*', (route) => route.fulfill({ json: { trees: [] } }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: rows }));
  await page.route('**/api/conversations/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/pending-input')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/messages')) {
      return route.fulfill({ json: { messages: [{ id: 'm1', role: 'assistant', text: MESSAGE, createdAt: timestamp, sequence: 1 }], workLog: [], streaming: false, window: { cursor: null, hasOlder: false, transcript: 'fixture' } } });
    }
    if (url.pathname.endsWith('/diffs')) return route.fulfill({ json: { summaries: [] } });
    if (url.pathname.endsWith('/changes')) return route.fulfill({ json: { uncommitted: [], commits: [] } });
    const key = decodeURIComponent(url.pathname.split('/')[3] ?? '');
    const row = rows.find((item) => item.name === key || String(item.id) === key);
    return row ? route.fulfill({ json: row }) : route.fulfill({ status: 404, json: { error: 'not found' } });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

/** Navigates, then waits until the new page's app shell has mounted: it reads the projects on mount (PAN-7031). */
async function loadShell(page: Page, navigate: () => Promise<unknown>): Promise<void> {
  const mounted = nextLoadResponse(page, isGet('/api/registered-projects'));
  await navigate();
  await mounted;
}

let dashboard: IsolatedDashboard;
let originalTmpdir: string | undefined;
test.beforeAll(async () => {
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  originalTmpdir = process.env['TMPDIR'];
  process.env['TMPDIR'] = ARTIFACT_DIR;
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
  if (originalTmpdir === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = originalTmpdir;
});

test('keeps the feed beside a conversation and remembers open state and width', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await installFixtures(page);
  await page.goto(`${dashboard.baseUrl}/conv/${FIRST}`);
  const column = page.getByTestId('right-column');
  await expect(page.getByText(MESSAGE)).toBeVisible({ timeout: 20_000 });
  await expect(column.getByText('Activity Feed')).toBeVisible();
  const mainBox = await page.locator('main').boundingBox();
  const feedBox = await column.boundingBox();
  expect(mainBox && feedBox && mainBox.x + mainBox.width <= feedBox.x).toBe(true);
  // PAN-6732: the feed follows the selected project, so the other project's conversation is not listed.
  await expect(column.getByRole('button', { name: /Alpha fixture conversation/ })).toBeVisible();
  await expect(column.getByRole('button', { name: /Beta fixture conversation/ })).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('overdeck.ui.lastProjectKey', 'beta'));
  await loadShell(page, () => page.goto(`${dashboard.baseUrl}/activity`));
  await column.getByRole('button', { name: /Beta fixture conversation/ }).click();
  // PAN-6610 (.pan/drafts/pan-6610.md line 83): a name-based /conv/:name URL is
  // canonicalized to /conv/:id (replace-only) once the deck history writer
  // resolves the conversation's numeric id, which can race ahead of this
  // assertion. Accept either form — both identify SECOND.
  await expect(page).toHaveURL(new RegExp(`/conv/(${SECOND}|${SECOND_ID})$`));
  await expect(column).toBeVisible();
  await loadShell(page, () => page.goto(`${dashboard.baseUrl}/conv/${FIRST}`));
  await expect(column).toBeVisible();
  const handle = page.getByTestId('right-column-resize');
  const handleBox = await handle.boundingBox();
  expect(handleBox).not.toBeNull();
  await page.mouse.move(handleBox!.x + 4, handleBox!.y + 100);
  await page.mouse.down();
  await page.mouse.move(handleBox!.x - 76, handleBox!.y + 100);
  await page.mouse.up();
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), WIDTH_KEY)).toBe('400');
  await loadShell(page, () => page.reload());
  await expect(column).toHaveCSS('width', '400px');
  await expect(page.getByText(MESSAGE)).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'conversation-feed-open.png') });
  await page.getByRole('button', { name: 'Toggle activity feed' }).click();
  await expect(column).toHaveCount(0);
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), OPEN_KEY)).toBe('false');
  await loadShell(page, () => page.reload());
  await expect(column).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle activity feed' }).click();
  await loadShell(page, () => page.reload());
  await expect(column).toBeVisible();
  await context.close();
});

test('uses a viewport-fitting drawer below 900 px and retains the Activity page', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 899, height: 800 } });
  const page = await context.newPage();
  await installFixtures(page);
  await page.goto(`${dashboard.baseUrl}/conv/${FIRST}`);
  const column = page.getByTestId('right-column');
  const overlay = page.getByTestId('right-column-overlay');
  await expect(page.getByText(MESSAGE)).toBeVisible({ timeout: 20_000 });
  // PAN-6648: with no saved preference the feed starts closed in drawer mode.
  await expect(column).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Toggle activity feed' })).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Toggle activity feed' }).click();
  await expect(column).toBeVisible();
  await expect(overlay).toBeVisible();
  await expect(page.getByTestId('right-column-resize')).toHaveCount(0);
  const narrowMain = await page.locator('main').boundingBox();
  expect(narrowMain).not.toBeNull();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const narrowFeed = await column.boundingBox();
  expect(narrowFeed && narrowFeed.x + narrowFeed.width <= 899).toBe(true);
  await page.screenshot({ path: path.join(ARTIFACT_DIR, 'drawer-open.png') });
  await overlay.click({ position: { x: 10, y: 100 } });
  await expect(column).toHaveCount(0);
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.getByRole('button', { name: 'Toggle activity feed' }).click();
  await expect(column).toBeVisible();
  await expect(overlay).toHaveCount(0);
  await expect(page.getByTestId('right-column-resize')).toBeVisible();
  const wideMain = await page.locator('main').boundingBox();
  expect(wideMain).not.toBeNull();
  expect(wideMain!.width).toBeLessThan(narrowMain!.width);
  await loadShell(page, () => page.goto(`${dashboard.baseUrl}/activity`));
  await expect(column).toBeVisible();
  await expect(page.getByTestId('activity-feed-tab')).toBeVisible();
  await expect(page.getByTestId('activity-feed-tab').getByTestId('activity-feed')).toBeVisible();
  await context.close();
});

test('beside the default left side the feed is a drawer at 1024 px and a column at 1440 px (PAN-7480)', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 800 } });
  const page = await context.newPage();
  await installFixtures(page);
  await page.addInitScript(() => localStorage.removeItem('overdeck.ui.leftColumnWidth'));
  await page.goto(`${dashboard.baseUrl}/conv/${FIRST}`);
  await expect(page.getByText(MESSAGE)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('right-column')).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle activity feed' }).click();
  await expect(page.getByTestId('right-column-overlay')).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(page.getByTestId('right-column')).toBeVisible();
  await expect(page.getByTestId('right-column-overlay')).toHaveCount(0);
  await context.close();
});
