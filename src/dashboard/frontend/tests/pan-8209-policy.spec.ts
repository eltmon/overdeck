// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8209: the fleet policy on the real Agents page of an isolated dashboard, at desktop and phone width. The policy is a
 * real file and the tags are real edits. Only the offline and the private state are stubbed.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

const POLICY = 'version: 1\nroutes:\n  review: { requires: [code-review], prefer: [role:worker] }\nhouse_rules:\n  billing: Do not change the billing service.\n';
let dashboard: IsolatedDashboard;
const file = () => join(dashboard.home, 'context', 'fleet.yaml');
const write = (text: string) => { mkdirSync(join(dashboard.home, 'context'), { recursive: true }); writeFileSync(file(), text); };
const area = (page: Page) => page.locator('[data-component="fleet-policy"]');
const open = (page: Page) => page.goto(`${dashboard.baseUrl}/agents?view=policy`, { waitUntil: 'domcontentloaded' });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test.beforeAll(async () => {
  test.setTimeout(180_000);
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => dashboard?.stop());
test.beforeEach(async ({ page }) => {
  rmSync(file(), { force: true });
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const fetched = await fetchForRoute(route, (response) => response.json() as Promise<object>);
    if (!fetched) return;
    await route.fulfill({ response: fetched.response, json: { ...fetched.body, experimental: { experimentalFeatures: true } } });
  });
});
test.afterEach(async ({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`goes from no file over an error to a table that follows the tags (${name})`, async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.setViewportSize(size);
    await open(page);
    await expect(area(page)).toContainText('There is no policy yet', { timeout: 20_000 });
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('empty.png') });

    write(POLICY.replace('[code-review]', `[made-up-${name}]`));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(area(page).getByRole('alert')).toContainText('Work of a blocked kind does not start.', { timeout: 20_000 });
    await expect(area(page).getByRole('region', { name: 'To correct' })).toContainText(`No agent has the tag "made-up-${name}".`);
    await expect(area(page).getByRole('region', { name: 'To correct' })).toContainText(`${file()}:3:`);
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('error.png') });

    // The operator gives the worker the tag on the page, and the text for the agents follows.
    write(POLICY);
    await page.goto(`${dashboard.baseUrl}/agents?view=capabilities`, { waitUntil: 'domcontentloaded' });
    const worker = page.locator('[data-component="target-row"]').filter({ has: page.getByRole('button', { name: /^worker Role on/ }) });
    await worker.getByRole('button', { name: /^worker Role on/ }).click({ timeout: 20_000 });
    await worker.getByRole('button', { name: 'Edit tags' }).click();
    await worker.getByLabel('Your tags, with commas between them').fill(`code-review, for-${name}`);
    await worker.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(worker).toContainText(`for-${name}`);
    await expect(worker.getByRole('button', { name: 'Edit tags' })).toBeVisible();
    expect(readFileSync(join(dashboard.home, 'context', 'fleet-policy', 'operator.md'), 'utf8')).toContain('| review | code-review | `worker` | none |');
    await page.getByTestId('agents-view-link-policy').click();
    const row = area(page).getByRole('table', { name: 'Who gets which work' }).getByRole('row').nth(1);
    await expect(row).toContainText('worker', { timeout: 20_000 });
    await expect(row.getByRole('rowheader')).toHaveText('review');
    await expect(area(page).getByRole('region', { name: 'House rules' })).toContainText('Do not change the billing service.');
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('table.png'), fullPage: true });
  });

  test(`opens with the keyboard, and says offline and private (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.route('**/api/agent-directory/policy**', (route) => route.abort());
    await page.goto(`${dashboard.baseUrl}/agents?view=capabilities`, { waitUntil: 'domcontentloaded' });
    const tab = page.getByTestId('agents-view-link-policy');
    await expect(tab).toBeInViewport({ timeout: 20_000 });
    if (name === 'phone') expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tab.focus();
    await page.keyboard.press('Enter');
    await expect(tab).toHaveAttribute('aria-current', 'page');
    await expect(area(page).getByRole('alert')).toContainText('The policy could not be loaded.');
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/agent-directory/policy**');
    await area(page).getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(area(page)).toContainText('There is no policy yet');

    await page.route('**/api/agent-directory/policy**', (route) => route.fulfill({ status: 403, json: { error: 'secret-agent' } }));
    await open(page);
    await expect(page.getByText('The policy is private.')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('body')).not.toContainText('secret-agent');
  });
}
