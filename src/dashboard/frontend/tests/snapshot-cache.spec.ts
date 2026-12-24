/**
 * PAN-7049: `seedEmptySnapshot` keeps a route mounted through an outage. Both tests close `/ws/rpc`
 * and fail the two reachability reads, so the outage never depends on load. Runs against an
 * **isolated** dashboard; `npm run build` first.
 */
import { expect, test, type Page } from '@playwright/test';
import { connectionSign } from './fixtures/connection-sign.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

/** Opens the backlog during an outage and waits until the app reports it. */
async function openDuringOutage(page: Page, { seeded }: { seeded: boolean }): Promise<void> {
  if (seeded) await seedEmptySnapshot(page);
  await page.route('**/api/health', (route) => route.abort());
  await page.route('**/api/version', (route) => route.abort());
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/backlog`, { waitUntil: 'domcontentloaded' });
  await expect(connectionSign(page, 'unreachable')).toBeVisible({ timeout: 30_000 });
}

test('a seeded snapshot keeps the route mounted while the server is unreachable', async ({ page }) => {
  await openDuringOutage(page, { seeded: true });
  await expect(page.getByTestId('backlog-sort-select')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-component="first-load-screen"]')).toHaveCount(0);
});

test('without the seed, the same outage replaces the route with the first-load screen', async ({ page }) => {
  await openDuringOutage(page, { seeded: false });
  await expect(page.locator('[data-component="first-load-screen"]')).toBeVisible();
  await expect(page.getByTestId('backlog-sort-select')).toHaveCount(0);
});
