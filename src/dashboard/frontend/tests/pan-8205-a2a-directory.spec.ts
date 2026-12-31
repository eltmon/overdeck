// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8205: tasks at an external A2A agent on the real Agents Directory, at
 * desktop and phone width. The receipts, the report and the file are on the disk
 * of an isolated dashboard; only the offline state is stubbed.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

const AGENT = 'agents.example.com/research';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const SAID = `The text below is from ${AGENT}.\n\n<img src=x onerror="document.title='owned'"> **March** is best. https://evil.example/x`;

let dashboard: IsolatedDashboard;

function seed(n: number, run: object, receipt: object): void {
  const dir = join(dashboard.home, 'agents', `agent-pan-1-worker-${n}`);
  mkdirSync(join(dir, 'reports'), { recursive: true });
  mkdirSync(join(dir, 'files'));
  const createdAt = new Date(Date.now() - 600_000).toISOString();
  writeFileSync(join(dir, 'remote.json'), JSON.stringify({
    v: 1, environmentId: 'a2a', label: AGENT, remoteId: AGENT, parentId: 'agent-pan-1', issueId: 'PAN-1', createdAt, state: 'exited', lastSeq: 1,
    lastSeenAt: null, lastAssistantMessage: null, idleAgeMs: null, unreachableSince: null, name: `run ${n}`, ...receipt,
    a2a: { agentId: AGENT, registeredAt: createdAt, messageId: 'm', taskId: 't', contextKey: 'c', deadlineAt: createdAt, outcome: 'completed', endedAt: new Date(Date.parse(createdAt) + 192_000).toISOString(), ...run },
  }));
  if (n !== 1) return;
  writeFileSync(join(dir, 'files', 'chart.png'), PNG);
  const files = [{ name: 'chart.png', mediaType: 'image/png', bytes: PNG.length, sha256: createHash('sha256').update(PNG).digest('hex') }];
  writeFileSync(join(dir, 'reports', '0001.json'), JSON.stringify({ seq: 1, at: createdAt, status: 'done', body: SAID, files }));
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  dashboard = await startIsolatedDashboard();
  seed(1, {}, {});
  // The dashboard has started, so it does not go on with this run: the receipt stays as it is.
  seed(2, { outcome: null, endedAt: null }, { state: 'running', lastSeq: 0, unreachableSince: new Date().toISOString() });
});
test.afterAll(async () => { await dashboard?.stop(); });
// A fresh home opens in Simple mode and hides the experimental pages; Agents is one of them.
test.beforeEach(async ({ page }) => {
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

const pane = (page: Page) => page.locator('[data-component="directory-detail"]');
const open = (page: Page, n: number) => page.goto(`${dashboard.baseUrl}/agents?view=history&node=issue:local:PAN-1&entry=agent-pan-1-worker-${n}`, { waitUntil: 'domcontentloaded' });

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`a finished run shows its parent, outcome, time, report and file (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await open(page, 1);
    await expect(pane(page).locator('[data-component="delegation-line"]')).toHaveText('Done after 3m 12s', { timeout: 15_000 });
    await expect(pane(page).getByRole('status')).toHaveText('Done');
    await expect(pane(page)).toContainText('Spawned by agent-pan-1');
    await expect(pane(page)).toContainText('cost unknown');
    await expect(pane(page)).toContainText('**March** is best.');
    await expect(pane(page).locator('img')).toHaveCount(0);
    expect(await page.title()).not.toBe('owned');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

    const file = pane(page).getByRole('link', { name: 'chart.png' });
    await expect(file).toHaveCount(1);
    await file.focus();
    await expect(file).toBeFocused();
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
    expect(readFileSync(await download.path())).toEqual(PNG);
    await page.screenshot({ path: info.outputPath('done.png') });
  });

  test(`a run without a connection says so, and has no report yet (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await open(page, 2);
    await expect(pane(page).locator('[data-component="delegation-line"]')).toContainText(`No connection to ${AGENT} for`, { timeout: 15_000 });
    await expect(pane(page).getByRole('status')).toHaveText(`No connection to ${AGENT}`);
    await expect(pane(page)).toContainText('No reply yet.');
    await page.screenshot({ path: info.outputPath('disconnected.png') });
  });

  test(`a report that does not load can be asked for again (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.route('**/api/workers/*/status', (route) => route.abort());
    await open(page, 1);
    await expect(pane(page).getByRole('alert')).toContainText('The report could not be loaded.', { timeout: 15_000 });
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/workers/*/status');
    const again = pane(page).getByRole('button', { name: 'Try again' });
    await again.focus();
    await page.keyboard.press('Enter');
    await expect(pane(page)).toContainText('**March** is best.');
  });
}
