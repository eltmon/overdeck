// playwright-ci: exclude measurement branch only (PAN-7164)
import { expect, test } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

let dashboard: IsolatedDashboard;
test.setTimeout(90_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

/** A real first load over plain HTTP, nothing mocked: when had the page's first reads all answered? */
for (const route of ['/', '/command-deck/__all-projects__']) {
  test(`first load ${route}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript((arm) => localStorage.setItem('measure:gate', arm), process.env.MEASURE_ARM ?? 'new');
    await page.goto(`${dashboard.baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('left-column')).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(9_000);
    const load = await page.evaluate(() => {
      const first = new Map<string, number>();
      for (const entry of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) {
        const { pathname, search } = new URL(entry.name);
        if (pathname.startsWith('/api/') && entry.startTime < 8_000 && !first.has(pathname + search)) first.set(pathname + search, entry.responseEnd);
      }
      const ends = [...first.values()].sort((a, b) => a - b);
      const at = (share: number) => Math.round(ends[Math.min(ends.length - 1, Math.floor(ends.length * share))] ?? 0);
      return { reads: ends.length, half: at(0.5), most: at(0.9), all: at(1), paint: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0) };
    });
    console.log(`MEASURE-LOAD ${process.env.MEASURE_ARM} ${route} reads=${load.reads} paint=${load.paint} half=${load.half} most=${load.most} all=${load.all}`);
    await context.close();
  });
}
