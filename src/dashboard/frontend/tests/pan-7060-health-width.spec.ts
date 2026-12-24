/**
 * PAN-7060 WI-12: Health fits the page at every width (FR-1, FR-2), and every status tile keeps
 * its label visible (FR-10).
 *
 * Runs against an isolated dashboard; `npm run build` first.
 */
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { SWEEP_VIEWPORT, sweepPage } from './fixtures/page-sweep.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

/** Six agents (components/HealthDashboard.test.tsx's createAgent shape); one with a 40-character ID. */
const AGENTS = [
  { id: 'agent-pan-7060-review-requirements-long', status: 'healthy', reasons: [] },
  { id: 'agent-pan-1', status: 'healthy', reasons: [] },
  { id: 'agent-pan-2', status: 'idle', reasons: [] },
  { id: 'agent-pan-3', status: 'waiting', reasons: [] },
  { id: 'agent-pan-4', status: 'warning', reasons: [] },
  { id: 'agent-pan-5', status: 'stalled', reasons: [] },
];

async function openHealth(page: Page, baseUrl: string): Promise<void> {
  await page.route('**/api/health/agents', (route) => route.fulfill({ json: AGENTS }));
  await page.route('**/api/specialists/projects', (route) => route.fulfill({ json: [] }));
  // Health is an experimental tab (App.tsx): with experimental features off, the page redirects
  // to Home once /api/settings resolves, so a check that only waits for the heading can win a
  // race against that redirect and silently measure Home instead.
  await page.route('**/api/settings', (route) => route.fulfill({ json: { experimental: { experimentalFeatures: true } } }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}/health`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Agent health' })).toBeVisible({ timeout: 30_000 });
  // A seeded agent card, not just the heading: the redirect would remove this too, and the
  // heading alone does not prove the settings read (and the race it could lose) has resolved.
  await expect(page.getByText('agent-pan-1', { exact: true })).toBeVisible({ timeout: 30_000 });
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

test('sweeps clean at every width', async ({ page }) => {
  await openHealth(page, dashboard.baseUrl);
  expect(await sweepPage(page, [1656, 976, 736, 480, 375, 360])).toEqual([]);
  // A redirect to Home would also sweep clean, so a clean sweep alone proves nothing: confirm
  // the page actually stayed on Health.
  expect(new URL(page.url()).pathname).toBe('/health');
});

const WIDTHS = [1656, 976, 736, 480, 375, 360] as const;

for (const width of WIDTHS) {
  test(`every status tile contains its label at ${width}px`, async ({ page }) => {
    await openHealth(page, dashboard.baseUrl);
    await page.evaluate(async (px) => {
      const main = document.querySelector('main')!;
      main.style.flex = 'none';
      main.style.width = `${px}px`;
      for (let i = 0; i < 2; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
    }, width);
    const problems = await page.evaluate(() => {
      const tiles = [...document.querySelectorAll<HTMLElement>('[aria-label*=" agents: "]')];
      const found: string[] = [];
      if (tiles.length !== 8) found.push(`found ${tiles.length} status tiles, expected 8`);
      for (const tile of tiles) {
        const tileBox = tile.getBoundingClientRect();
        const label = [...tile.querySelectorAll('div')].find((el) => el.textContent && !/^\d+$/.test(el.textContent.trim()) && el.children.length === 0);
        if (!label) {
          found.push(`"${tile.getAttribute('aria-label')}" has no label element`);
          continue;
        }
        const labelBox = label.getBoundingClientRect();
        if (labelBox.left < tileBox.left - 0.5 || labelBox.right > tileBox.right + 0.5) {
          found.push(`"${tile.getAttribute('aria-label')}" label runs outside its tile`);
        }
        if (label.scrollWidth > label.clientWidth + 1) {
          found.push(`"${tile.getAttribute('aria-label')}" label is cut`);
        }
      }
      return found;
    });
    expect(problems).toEqual([]);
    expect(new URL(page.url()).pathname).toBe('/health');
  });
}
