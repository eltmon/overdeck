// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard settings specs do
/**
 * PAN-8204: custom gateways on the real screen, at desktop and phone width.
 *
 * An isolated dashboard (its own home, no Deacon) saves to its own config.yaml
 * and asks a loopback server for the models. Only the directory answer and the
 * offline state are stubbed.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

/** Built at run time: a literal would look like a leaked key to a push scan. */
const KEY = ['sk', 'screen', 'x'.repeat(24)].join('-');
const MODEL = 'custom:acme/vendor/nested/model';

let dashboard: IsolatedDashboard;
let server: Server;
let address: string;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = createServer((request, response) => {
    const allowed = request.headers.authorization === `Bearer ${KEY}`;
    response.writeHead(allowed ? 200 : 401, { 'content-type': 'application/json' });
    response.end(allowed ? JSON.stringify({ data: [{ id: 'vendor/nested/model' }, { id: 'small' }] }) : JSON.stringify({ error: 'no' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
  await new Promise((resolve) => server.close(resolve));
});

test.afterEach(async ({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

const panel = (page: Page) => page.locator('[data-settings-place="custom-gateways"]');
async function openPanel(page: Page) {
  await page.goto(`${dashboard.baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
  await panel(page).scrollIntoViewIfNeeded({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Add gateway' })).toBeVisible();
}
/** Nothing sticks out of the page, and every shown control of the panel has a name. */
async function expectSound(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const box = (await panel(page).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  for (const control of await panel(page).locator('button, input, select').all()) await expect(control).toHaveAccessibleName(/\S/);
}

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`a gateway is added, refused, corrected and removed (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await openPanel(page);
    await expect(panel(page)).toContainText('No gateways yet.');
    await page.screenshot({ path: info.outputPath('empty.png') });

    await panel(page).getByRole('button', { name: 'Add gateway' }).click();
    // The keyboard alone: the name has the focus, Tab goes to the address and the key, Enter saves.
    await expect(panel(page).getByLabel(/^Name/)).toBeFocused();
    await page.keyboard.type('acme');
    await page.keyboard.press('Tab');
    await page.keyboard.type('http://gateway.example.com/v1');
    await page.keyboard.press('Tab');
    await page.keyboard.type('wrong-word');
    await page.keyboard.press('Enter');
    await expect(panel(page).getByRole('alert')).toContainText('baseUrl must use https://');
    await expect(panel(page)).toContainText('the key crosses your network unencrypted');
    await expectSound(page);
    await page.screenshot({ path: info.outputPath('refused.png') });

    await panel(page).getByLabel(/^Address/).fill(address);
    await panel(page).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(panel(page)).toContainText('No models');
    await expect(panel(page).getByRole('button', { name: 'Edit acme' })).toBeFocused();
    await expect(panel(page).getByText('No models')).toBeInViewport();
    await page.screenshot({ path: info.outputPath('no-models.png') });

    await panel(page).getByRole('button', { name: 'Edit acme' }).click();
    await panel(page).getByLabel(/^Key/).fill(KEY);
    await panel(page).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(panel(page)).toContainText('2 models');
    await expect(panel(page).getByRole('button', { name: 'Edit acme' })).toBeFocused();
    await expect(panel(page).getByText('2 models')).toBeInViewport();
    await panel(page).getByRole('button', { name: 'Edit acme' }).click();
    await panel(page).getByRole('button', { name: 'Add model' }).click();
    await panel(page).getByLabel('Model id').fill('vendor/nested/model');
    await panel(page).getByLabel('Input price of vendor/nested/model').fill('0.5');
    await panel(page).getByRole('button', { name: 'Add header' }).click();
    await panel(page).getByLabel('Value of HTTP-Referer').fill('https://example.com');
    await expectSound(page);
    await page.screenshot({ path: info.outputPath('form.png') });
    await panel(page).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(panel(page)).toContainText('1 model');

    const yaml = readFileSync(join(dashboard.home, 'config.yaml'), 'utf8');
    expect(yaml).toContain('vendor/nested/model');
    expect(yaml).not.toContain(KEY);
    expect(await page.content()).not.toContain(KEY);

    // The point of a gateway: a role and a workhorse take its model, and the next save of the page still works.
    const review = page.getByLabel('Review model');
    const cheap = page.getByLabel('Cheap', { exact: true });
    await review.selectOption(MODEL);
    await expect(page.getByText('Role config updated').first()).toBeVisible();
    await cheap.selectOption(MODEL);
    await expect.poll(() => readFileSync(join(dashboard.home, 'config.yaml'), 'utf8')).toMatch(new RegExp(`cheap: ["']?${MODEL}`));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(review).toHaveValue(MODEL, { timeout: 30_000 });
    await expect(cheap).toHaveValue(MODEL);
    await review.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('role.png') });

    await panel(page).getByRole('button', { name: 'Edit acme' }).click();
    await panel(page).getByRole('button', { name: 'Remove gateway' }).click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(panel(page)).toContainText('No gateways yet.');

    // A role that still names the removed gateway blocks no other setting.
    await expect(review).toHaveValue(MODEL);
    await cheap.selectOption('claude-haiku-5-5');
    await expect.poll(() => readFileSync(join(dashboard.home, 'config.yaml'), 'utf8')).toMatch(/cheap: ["']?claude-haiku-5-5/);
    await review.selectOption('workhorse:expensive');
    await expect.poll(() => readFileSync(join(dashboard.home, 'config.yaml'), 'utf8')).not.toContain(MODEL);
  });

  test(`the panel says when the dashboard does not answer, and recovers (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.route('**/api/settings/custom-gateways*', (route) => route.abort());
    await page.goto(`${dashboard.baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
    await panel(page).scrollIntoViewIfNeeded({ timeout: 30_000 });
    await expect(panel(page).getByRole('alert')).toContainText('The gateways could not be read');
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/settings/custom-gateways*');
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(panel(page)).toContainText('No gateways yet.');
    await expect(panel(page).getByRole('alert')).toHaveCount(0);
  });

  test(`a worker's row and detail show tokens and cost (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    const worker = (id: string, gatewayUsage: object, costUsd: number | null) => ({
      id, kind: 'agent', label: id, location: 'local', projectKey: 'overdeck', issueId: 'PAN-1', issueTitle: null, parentId: null, role: 'worker',
      harness: 'pi', model: MODEL, state: 'ended', startedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), costUsd, gatewayUsage, source: 'overdeck', transcript: null,
    });
    await page.route('**/api/agent-directory*', (route) => route.fulfill({ json: { generatedAt: new Date().toISOString(), windowHours: 24, entries: [
      worker('agent-pan-1-worker-1', { tokens: { input: 12_300, output: 1_100 }, costUsd: 0, basis: 'reported' }, 0),
      worker('agent-pan-1-worker-2', { tokens: { input: 900, output: 20 }, costUsd: 0.0042, basis: 'estimated' }, 0.0042),
      worker('agent-pan-1-worker-3', { tokens: null, costUsd: null, basis: 'unknown' }, null),
    ] } }));
    await page.route('**/api/settings', async (route) => {
      const fetched = await fetchForRoute(route, (response) => response.json());
      if (!fetched) return;
      const { response, body: json } = fetched;
      await route.fulfill({ response, json: { ...json, experimental: { ...json.experimental, experimentalFeatures: true } } });
    });
    await page.goto(`${dashboard.baseUrl}/agents?view=history`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('12.3K in · 1.1K out · $0.00 reported').first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('900 in · 20 out · $0.0042 estimated').first()).toBeVisible();
    await expect(page.getByText('tokens unknown · cost unknown').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    // The amount and its basis are the point of the line, so no column may cut them off.
    for (const usage of await page.locator('[data-component="gateway-usage"]').all()) {
      expect(await usage.evaluate((node) => {
        const clip = node.parentElement!.getBoundingClientRect();
        return node.getBoundingClientRect().right <= clip.right + 1 && node.parentElement!.scrollWidth <= node.parentElement!.clientWidth + 1;
      })).toBe(true);
    }
    await page.screenshot({ path: info.outputPath('directory.png') });
  });
}
