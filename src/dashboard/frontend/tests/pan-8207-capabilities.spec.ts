// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8207: capability tags on the real Agents page of an isolated dashboard, at desktop and phone width.
 * The registry is a real file from a server on this computer. Only the empty and the offline state are stubbed.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

let dashboard: IsolatedDashboard;
let registry: Server;
let status = 200;
let agents: unknown[] = [];

test.beforeAll(async () => {
  test.setTimeout(180_000);
  registry = createServer((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ agents }));
  });
  await new Promise<void>((resolve) => { registry.listen(0, '127.0.0.1', resolve); });
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => {
  registry?.close();
  await dashboard?.stop();
});
test.beforeEach(async ({ context }) => {
  status = 200;
  await context.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  await context.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const fetched = await fetchForRoute(route, (response) => response.json() as Promise<object>);
    if (!fetched) return;
    await route.fulfill({ response: fetched.response, json: { ...fetched.body, experimental: { experimentalFeatures: true } } });
  });
});
test.afterEach(async ({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }));

const area = (page: Page) => page.locator('[data-component="agent-capabilities"]');
const open = (page: Page, query = '') => page.goto(`${dashboard.baseUrl}/agents?view=capabilities${query}`, { waitUntil: 'domcontentloaded' });
const row = (page: Page, name: string) => area(page).locator('[data-component="target-row"]').filter({ has: page.getByRole('button', { name: new RegExp(`^${name} Role on`) }) });
const toggle = (page: Page, name: string) => row(page, name).getByRole('button', { name: new RegExp(`^${name} Role on`) });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

for (const [name, size, role] of [['desktop', { width: 1280, height: 800 }, 'work'], ['phone', { width: 390, height: 844 }, 'plan']] as const) {
  test(`the keyboard edits tags, and a stale editor sees what changed (${name})`, async ({ page, context }, info) => {
    await page.setViewportSize(size);
    await open(page);
    await expect(row(page, 'worker')).toContainText('Can take work', { timeout: 15_000 });
    await expect(row(page, 'review')).toContainText('Overdeck starts this role itself');
    await noSideScroll(page);
    // The fourth view leaves Start agent on its line.
    const tops = await Promise.all([page.getByTestId('agents-view-link-live'), page.getByRole('button', { name: 'Start agent' })].map(async (part) => { const box = (await part.boundingBox())!; return box.y + box.height / 2; }));
    expect(Math.abs(tops[0]! - tops[1]!)).toBeLessThan(12);
    await page.screenshot({ path: info.outputPath('list.png') });

    await toggle(page, role).press('Enter');
    await row(page, role).getByRole('button', { name: 'Edit tags' }).press('Enter');
    const input = row(page, role).getByLabel('Your tags, with commas between them');
    await expect(input).toBeFocused();

    const other = await context.newPage();
    await open(other);
    await toggle(other, role).click();
    await row(other, role).getByRole('button', { name: 'Edit tags' }).click();
    await row(other, role).getByLabel('Your tags, with commas between them').fill(`Android, ${name}`);
    await row(other, role).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(row(other, role)).toContainText('android');
    await other.close();

    await input.fill(`ios, ${name}`);
    await input.press('Enter');
    await expect(row(page, role).getByRole('alert')).toContainText(`Your tags are now: android, ${name}.`);
    await expect(input).toHaveValue(`ios, ${name}`);
    await noSideScroll(page);
    await row(page, role).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('conflict.png') });
    await row(page, role).getByRole('button', { name: 'Save mine over it' }).press('Enter');
    await expect(row(page, role).getByRole('button', { name: 'Edit tags' })).toBeFocused();

    await row(page, role).getByRole('button', { name: 'History' }).press('Enter');
    await expect(row(page, role).getByRole('list')).toContainText('added ios; took away android');
    await page.screenshot({ path: info.outputPath('history.png') });
    await area(page).getByLabel('Capability').selectOption(name);
    await expect(area(page).locator('[data-component="target-row"]')).toHaveCount(1);
    await page.reload();
    await expect(area(page).locator('[data-component="target-row"]')).toHaveCount(1);
  });

  test(`a registry is looked at, approved, kept through a failure, and stopped (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    agents = [{ name: 'worker', capabilities: ['Mobile QA'] }, { name: 'Nobody', capabilities: ['x'] }];
    await open(page);
    await area(page).getByLabel('Address of the file').fill(`http://127.0.0.1:${(registry.address() as AddressInfo).port}/agents.json`);
    await area(page).getByRole('button', { name: 'Show what it would change' }).click();
    const preview = area(page).getByRole('group', { name: 'Preview' });
    await expect(preview).toContainText('worker: added mobile-qa');
    await expect(preview).toContainText('Nobody: Nothing here has this name or id.');
    await expect(row(page, 'worker')).not.toContainText('mobile-qa');
    await preview.scrollIntoViewIfNeeded();
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('preview.png') });
    await preview.getByRole('button', { name: 'Approve and import' }).click();
    await expect(row(page, 'worker')).toContainText('mobile-qa');

    status = 503;
    await area(page).getByRole('button', { name: 'Look now' }).click();
    await expect(area(page).getByRole('alert')).toContainText('The registry answered HTTP 503. The tags of the last import stay.');
    await expect(row(page, 'worker')).toContainText('mobile-qa');
    await page.screenshot({ path: info.outputPath('failed.png') });

    await area(page).getByRole('button', { name: 'Stop using it' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Stop and remove its tags' }).click();
    await expect(row(page, 'worker')).not.toContainText('mobile-qa');
    await expect(area(page).getByLabel('Address of the file')).toBeVisible();
  });

  test(`empty and offline say so (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.route('**/api/agent-directory/targets', (route) => route.fulfill({ json: { targets: [], mayEdit: false } }));
    await open(page);
    await expect(area(page)).toContainText('There is nobody here that you can see.', { timeout: 15_000 });
    await page.unroute('**/api/agent-directory/targets');
    await page.route('**/api/agent-directory/targets', (route) => route.abort());
    await page.reload();
    await expect(area(page).getByRole('alert')).toContainText('The agents could not be loaded.', { timeout: 15_000 });
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/agent-directory/targets');
    await area(page).getByRole('button', { name: 'Try again' }).click();
    await expect(row(page, 'worker')).toBeVisible();
  });
}
