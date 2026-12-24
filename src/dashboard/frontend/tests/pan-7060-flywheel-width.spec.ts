/**
 * PAN-7060 WI-6: Flywheel fits the page at every width (FR-1, FR-2), and the rail shows beside the
 * conversation only when the page is 840 px or wider, with the conversation keeping at least
 * 420 px (FR-6).
 *
 * Seeded as openBoard in tests/pan-5283-flywheel-board.spec.ts, plus one active order book so the
 * rail shows its card. Runs against an isolated dashboard with `/ws/rpc` closed; `npm run build`
 * first.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { SWEEP_VIEWPORT, sweepPage } from './fixtures/page-sweep.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLYWHEEL_STATUS = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8'));

const NOW = '2026-12-23T12:00:00.000Z';
const SAVED_SPLIT = 560;

const BOOK = {
  id: 'book-active', name: 'December intake', status: 'ready', phase: 'active', queuePosition: 1, finished: false,
  settings: { laneAConcurrency: 2, posture: 'open' },
  items: [
    { issue: 'PAN-301', lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: NOW, addedBy: 'operator' },
    { issue: 'PAN-302', lane: 'A', order: 2, prereqs: [], reVerify: false, addedAt: NOW, addedBy: 'operator' },
    { issue: 'PAN-303', lane: 'A', order: 3, prereqs: [], reVerify: false, addedAt: NOW, addedBy: 'operator' },
  ],
  createdAt: NOW, updatedAt: NOW,
  progress: { total: 3, landed: 0, drained: false, items: [
    { issue: 'PAN-301', closed: false, parked: false, terminal: false },
    { issue: 'PAN-302', closed: false, parked: false, terminal: false },
    { issue: 'PAN-303', closed: false, parked: false, terminal: false },
  ] },
};

async function openFlywheel(page: Page, baseUrl: string): Promise<void> {
  await page.addInitScript((split) => {
    try {
      window.localStorage.setItem('overdeck.ui.theme', 'light');
      window.localStorage.setItem('overdeck.ui.flywheelSplitWidth', String(split));
    } catch { /* storage blocked */ }
  }, SAVED_SPLIT);
  // Registered first: Playwright checks the most-recently-registered matching route first, so the
  // specific routes below take priority and this is only the net for anything else the shell reads.
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: FLYWHEEL_STATUS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/orders', (route) => route.fulfill({ json: { books: [BOOK] } }));
  await page.route('**/api/orders?*', (route) => route.fulfill({ json: { books: [BOOK] } }));
  await page.route('**/api/merge-train/config', (route) => route.fulfill({ json: { auto_pickup_backlog: false, require_uat_before_merge: true, merge_train_enabled: true, batch_size: 3, batch_wait_minutes: 30 } }));
  await page.route('**/api/merge-train/board*', (route) => route.fulfill({ json: { masterEnabled: true, projects: [] } }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}/flywheel`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Active order book')).toBeVisible({ timeout: 30_000 });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('sweeps clean at every width with a 560 px saved split', async ({ page }) => {
  await openFlywheel(page, dashboard.baseUrl);
  expect(await sweepPage(page, [1656, 976, 900, 840, 736, 480, 375, 360])).toEqual([]);
});

for (const width of [840, 900] as const) {
  test(`the conversation renders beside the rail, at least 420 px wide, at ${width}px`, async ({ page }) => {
    await openFlywheel(page, dashboard.baseUrl);
    await page.evaluate(async (px) => {
      const main = document.querySelector('main')!;
      main.style.flex = 'none';
      main.style.width = `${px}px`;
      for (let i = 0; i < 2; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    }, width);
    const rail = page.getByLabel('Flywheel control rail');
    const conversation = page.getByLabel('Flywheel conversation column');
    await expect(rail).toBeVisible();
    await expect(conversation).toBeVisible();
    const [railBox, convoBox] = await Promise.all([rail.boundingBox(), conversation.boundingBox()]);
    expect(railBox).not.toBeNull();
    expect(convoBox).not.toBeNull();
    expect(convoBox!.x).toBeGreaterThanOrEqual(railBox!.x + railBox!.width - 0.5);
    expect(convoBox!.width).toBeGreaterThanOrEqual(419.5);
  });
}

test('the conversation renders below the rail at 736px, both as wide as the page', async ({ page }) => {
  await openFlywheel(page, dashboard.baseUrl);
  await page.evaluate(async () => {
    const main = document.querySelector('main')!;
    main.style.flex = 'none';
    main.style.width = '736px';
    for (let i = 0; i < 2; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  const rail = page.getByLabel('Flywheel control rail');
  const conversation = page.getByLabel('Flywheel conversation column');
  await expect(rail).toBeVisible();
  await expect(conversation).toBeVisible();
  const [railBox, convoBox] = await Promise.all([rail.boundingBox(), conversation.boundingBox()]);
  expect(railBox).not.toBeNull();
  expect(convoBox).not.toBeNull();
  expect(convoBox!.y).toBeGreaterThanOrEqual(railBox!.y + railBox!.height - 0.5);
  // Within the 15 px scrollbar's worth of slack either way.
  expect(Math.abs(railBox!.width - 736)).toBeLessThanOrEqual(15);
  expect(Math.abs(convoBox!.width - 736)).toBeLessThanOrEqual(15);
});
