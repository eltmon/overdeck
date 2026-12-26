/** PAN-7107. Run npm run build first. The isolated dashboard serves dist. */
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const registeredProjects = [
  { key: 'alpha', name: 'Alpha', path: '/workspaces/alpha' },
];

function conv(id: number, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    title: name,
    tmuxSession: `conv-${name}`,
    status: 'ended',
    cwd: '/workspaces/alpha',
    issueId: null,
    createdAt: new Date(Date.UTC(2026, 11, 1, 12, -id)).toISOString(),
    endedAt: new Date(Date.UTC(2026, 11, 1, 12, -id + 1)).toISOString(),
    lastAttachedAt: null,
    sessionAlive: false,
    startedBy: 'operator',
    ...extra,
  };
}

const lane = (id: number, name: string, key: string) =>
  conv(id, name, { parentConversationId: 6, gauntletRun: 'hotel', laneKey: key, laneRole: 'builder', laneIteration: 1 });

const conversations = [
  conv(1, 'handoff-root'),
  conv(2, 'finished-successor', { parentConversationId: 1 }),
  conv(3, 'mixed-root'),
  conv(4, 'mixed-successor', { parentConversationId: 3 }),
  conv(5, 'mixed-lane', { parentConversationId: 3, gauntletRun: 'hotel', laneKey: 'north', laneRole: 'builder', laneIteration: 1 }),
  conv(6, 'lanes-root'),
  lane(7, 'lane-a', 'a'),
  lane(8, 'lane-b', 'b'),
  lane(9, 'lane-c', 'c'),
];

const row = (page: Page, name: string) => page.locator(`[data-conversation-name="${name}"]`);

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function openAllProjects(page: Page, theme: 'light' | 'dark', viewport: { width: number; height: number }) {
  await page.addInitScript((t) => {
    localStorage.setItem('overdeck.ui.theme', t);
    localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  }, theme);
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: registeredProjects }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.setViewportSize(viewport);
  await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
  if (viewport.width < 900) {
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await expect(page.getByTestId('left-column')).toBeVisible();
  }
}

const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

for (const theme of ['light', 'dark'] as const) {
  for (const viewport of viewports) {
    test(`a group with a successor starts open and a lanes-only group starts closed at ${viewport.width} px (${theme})`, async ({ page }) => {
      await openAllProjects(page, theme, viewport);

      await expect(row(page, 'finished-successor')).toBeVisible({ timeout: 30_000 });
      await expect(row(page, 'mixed-successor')).toBeVisible();
      await expect(row(page, 'mixed-lane')).toBeVisible();

      await expect(page.getByRole('button', { name: 'Show 3 lanes of lanes-root' })).toHaveAttribute('aria-expanded', 'false');
      await expect(row(page, 'lane-a')).toHaveCount(0);

      const dir = process.env.PAN7107_SCREENSHOT_DIR;
      const file = `left-list-${viewport.width}-${theme}.png`;
      await page.getByTestId('left-conversations').screenshot({ path: dir ? path.join(dir, file) : test.info().outputPath(file) });
    });
  }
}

test('a closed successor group stays closed after a reload', async ({ page }) => {
  await openAllProjects(page, 'light', { width: 1440, height: 900 });
  await expect(row(page, 'finished-successor')).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'Hide 1 successor of handoff-root' }).click();
  await expect(row(page, 'finished-successor')).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole('button', { name: 'Show 1 successor of handoff-root' })).toHaveAttribute('aria-expanded', 'false');
  await expect(row(page, 'finished-successor')).toHaveCount(0);
});
