/**
 * Flywheel freshness in every theme, at desktop and phone width (PAN-7926).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). `npm run build` first: the fixture
 * serves the built frontend from `dist`.
 *
 * `GET /api/flywheel/status` is the PAN-5283 board fixture, whose payload
 * decides the freshness, and the browser clock is fixed next to its ticks.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Browser, type Locator, type Page } from '@playwright/test';
import { DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { installPainter, lowContrast } from './fixtures/paint.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { setLook } from './fixtures/theme-pages.js';

test.setTimeout(120_000);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIVE = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8'));
const STATUSES = {
  live: LIVE,
  stalled: { ...LIVE, freshness: 'stalled', lastTick: { ...LIVE.lastTick, at: '2026-11-14T18:20:00.000Z' } },
};
const LABELS = { live: 'last tick 20s ago', stalled: 'stalled — last tick 40m ago' };
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
} as const;

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

async function openPage(browser: Browser, viewport: keyof typeof VIEWPORTS, freshness: keyof typeof STATUSES): Promise<Page> {
  const phone = viewport === 'phone';
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport], ...(phone ? { hasTouch: true, isMobile: true } : {}) });
  // The session feed opens by default and would leave the page 70 px at phone width.
  if (phone) await context.addInitScript(() => window.localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false'));
  const page = await context.newPage();
  await page.clock.setFixedTime('2026-11-14T19:00:00.000Z');
  await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: STATUSES[freshness] }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/flywheel`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('flywheel-lane-board')).toBeVisible({ timeout: 60_000 });
  // Without this a color read just after `setLook` is one frame of a transition.
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  await page.evaluate(() => document.fonts.ready);
  await installPainter(page);
  return page;
}

async function assertOnePlace(page: Page, freshness: Locator, state: keyof typeof STATUSES): Promise<void> {
  await expect(freshness).toHaveText(LABELS[state]);
  await expect(freshness.locator('[data-tone]')).toHaveCount(state === 'stalled' ? 1 : 0);
}

for (const viewport of ['desktop', 'phone'] as const) {
  for (const state of ['live', 'stalled'] as const) {
    test(`${state} freshness at ${viewport} width reads in every theme`, async ({ browser }, testInfo) => {
      const page = await openPage(browser, viewport, state);
      const header = page.locator('header').filter({ has: page.getByTestId('flywheel-run-chip') });
      const inHeader = header.getByTestId('flywheel-freshness');
      await assertOnePlace(page, inHeader, state);
      await assertOnePlace(page, page.getByTestId('flywheel-status-pane').getByTestId('flywheel-freshness'), state);

      const order = await header.locator('[data-testid="flywheel-freshness"], [data-testid="flywheel-run-chip"]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
      expect(order).toEqual(state === 'stalled'
        ? ['flywheel-freshness', 'flywheel-run-chip']
        : ['flywheel-run-chip', 'flywheel-freshness']);

      for (const theme of DESIGN_LANGUAGE_IDS) {
        for (const dark of [false, true]) {
          const look = `${theme} ${dark ? 'dark' : 'light'}`;
          await setLook(page, theme, dark);
          expect(await lowContrast(page, '[data-testid="flywheel-freshness"]'), look).toEqual([]);
          const widths = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
          expect(widths[0], look).toBeLessThanOrEqual(widths[1]!);
        }
      }
      await setLook(page, 'broadsheet', false);
      await page.screenshot({ path: testInfo.outputPath(`${viewport}-${state}.png`) });

      if (viewport === 'phone') {
        await inHeader.tap();
        const tooltip = page.getByRole('tooltip');
        await expect(tooltip).toContainText('Stalled');
        // The role sits on a hidden copy; the box to measure is the painted one.
        const painted = page.locator('[data-radix-popper-content-wrapper]');
        const box = (await painted.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(VIEWPORTS.phone.width);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(VIEWPORTS.phone.height);
        await page.screenshot({ path: testInfo.outputPath(`${viewport}-${state}-tooltip.png`) });
        await page.getByRole('heading', { level: 1, name: 'Flywheel' }).tap();
        await expect(tooltip).toHaveCount(0);
      }
      await page.context().close();
    });
  }
}
