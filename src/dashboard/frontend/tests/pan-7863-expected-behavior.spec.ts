/**
 * PAN-7863: the "Expected behavior" page of the Plan tab, in a light and a dark
 * theme: what the request must lead to, and what covers each result.
 *
 * Seeded with openSeededHome, against an isolated dashboard. `npm run build` first.
 * Each test saves a screenshot in its own output folder, and in
 * `EXPECTED_BEHAVIOR_SCREENSHOTS` when that is set.
 */
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openSeededHome } from './fixtures/project-home.js';

test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 1100 } });

const request = (quote: string) => ({ type: 'request', quote });
const criterion = (id: string, title: string) => ({ id, title, status: 'pending', metadata: { kind: 'acceptance_criterion' } });
const SOURCE = JSON.stringify({
  xBRIEFInfo: { version: '0.8', created: '2026-12-28T10:00:00Z' },
  plan: {
    id: 'PAN-101',
    title: 'Start a run for each event',
    status: 'draft',
    items: [{
      id: 'intake',
      title: 'Take in events',
      status: 'pending',
      items: [
        criterion('intake.ac1', 'Given the same event twice, when it arrives, then one run starts.'),
        criterion('intake.ac2', 'Given a second, different event on the issue, when it arrives, then it starts its own run.'),
      ],
    }],
    edges: [],
    metadata: {
      expectedBehaviors: [
        {
          id: 'repeat-delivery', expected: 'The same event delivered twice starts one run', basis: 'explicit', foundBy: 'planner',
          source: request('that must not start a second run'), decision: { type: 'covered', item: 'intake', criterion: 'intake.ac1' },
        },
        {
          id: 'distinct-event', expected: 'A different event on the same issue starts its own run', basis: 'explicit', foundBy: 'critic',
          source: request('Start a run for each new event'), decision: { type: 'covered', item: 'intake', criterion: 'intake.ac2', added: true },
        },
        {
          id: 'closed-issue', expected: 'An event on a closed issue starts no run', basis: 'inferred', foundBy: 'planner',
          source: request('each new event on an issue'), decision: { type: 'excluded', reason: 'The tracker sends no events for closed issues' },
        },
        {
          id: 'long-text', expected: `An event with a long name still fits: ${'event-name-without-a-break-'.repeat(12)}`, basis: 'inferred', foundBy: 'critic',
          source: { type: 'scenario', id: 'runs.long-name' },
        },
      ],
    },
  },
});

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

for (const theme of ['light', 'dark'] as const) {
  test(`the Expected behavior page in the ${theme} theme`, async ({ page }, testInfo) => {
    await openSeededHome(page, dashboard.baseUrl, { theme, needsYou: false });
    await page.route(/\/api\/workspaces\/PAN-101\/plan(\?.*)?$/, (route) => route.fulfill({ json: { source: SOURCE, statuses: {}, criticalPath: ['intake'] } }));
    await page.goto(`${dashboard.baseUrl}/command-deck/overdeck/PAN-101?tab=plan`, { waitUntil: 'domcontentloaded' });

    const plan = page.getByRole('region', { name: 'PAN-101 plan' });
    const entry = plan.locator('nav').getByRole('button', { name: /^Expected behavior/ });
    await expect(entry).toContainText('4 · 1 open', { timeout: 30_000 });
    await entry.click();

    await expect(plan.getByRole('heading', { name: 'Expected behavior', exact: true })).toBeVisible();
    await expect(plan.locator('.behavior')).toHaveCount(4);
    await expect(plan.locator('.behavior').nth(1)).toContainText('Criterion added for this');
    await expect(plan.locator('.behavior').nth(2)).toContainText('The tracker sends no events for closed issues');
    await expect(plan.locator('.behavior').nth(3)).toContainText('No owner');

    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    expect(await plan.locator('main').evaluate((main) => main.scrollWidth - main.clientWidth)).toBeLessThanOrEqual(0);

    const name = `expected-behavior-${theme}.png`;
    await page.screenshot({ path: testInfo.outputPath(name) });
    const folder = process.env['EXPECTED_BEHAVIOR_SCREENSHOTS'];
    if (folder) await page.screenshot({ path: join(folder, name) });

    await plan.locator('.behavior').nth(1).locator('.owner').getByRole('button').click();
    await expect(plan.locator('main h1')).toHaveText(/a second, different event on the issue/);
  });
}
