/**
 * PAN-6648 — on a fresh profile at phone width the activity feed must start
 * closed, not covering Home behind its drawer overlay. Proved at 390×844
 * against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the
 * operator's live dashboard on :3011). `npm run build` first: the fixture
 * serves the built frontend from `dist`.
 *
 * Scaffolding copied from pan-5976-home-phone-width.spec.ts.
 */

import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

const SHOT_DIR = 'test-results';

const PREREQUISITES = {
  platform: 'linux',
  allRequiredFound: true,
  checks: [
    { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
    { id: 'tmux', name: 'tmux', required: false, purpose: 'p', found: true, version: '3.3', install: { linux: '', mac: '', win: '' } },
    { id: 'docker', name: 'Docker', required: false, purpose: 'p', found: true, version: '27', install: { linux: '', mac: '', win: '' } },
  ],
  auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null },
  memory: { availableGb: 31.2, warnGb: 4, low: false },
};

const FABLE_MODEL = { id: 'claude-fable-5', name: 'Claude Fable 5 (1M context)', costPer1MTokens: 30 };

type Mode = 'simple' | 'advanced';

/** Never seeds 'false' — only a saved 'true' (or nothing) exercises the width-aware default. */
async function installFixtures(page: Page, mode: Mode, open?: 'true'): Promise<void> {
  await page.addInitScript(({ uiMode, open: openArg }) => {
    localStorage.setItem('overdeck:ui-mode', uiMode);
    if (openArg) localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', openArg);
  }, { uiMode: mode, open });

  const project = { key: 'overdeck', name: 'overdeck', path: '/home/user/Projects/overdeck' };

  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({
      response,
      json: { ...json, models: { ...json.models, default_conversation_model: 'claude-fable-5' } },
    });
  });
  await page.route('**/api/settings/available-models', (route) => route.fulfill({ json: { anthropic: [FABLE_MODEL] } }));
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: PREREQUISITES }));
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 10.77 } } }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/registry/features', (route) => route.fulfill({ json: { entries: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6648 activity feed drawer default at phone width', () => {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${mode} mode starts with the drawer closed on a fresh profile`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2, hasTouch: true });
      try {
        const page = await context.newPage();
        await installFixtures(page, mode);
        await page.goto(`${dashboard.baseUrl}/`);
        await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });
        const toggle = page.getByTestId('topbar-activity-feed');
        await expect(toggle).toBeVisible();

        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await expect(page.getByTestId('right-column-overlay')).toHaveCount(0);
        await expect(page.getByTestId('right-column')).toHaveCount(0);
        expect(await page.evaluate(() => localStorage.getItem('overdeck.ui.sessionFeedSidebarOpen'))).toBeNull();

        await page.screenshot({ path: `${SHOT_DIR}/pan-6648-${mode}-closed.png` });
      } finally {
        await closeContextQuietly(context);
      }
    });
  }

  test('a saved true still opens the drawer', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2, hasTouch: true });
    try {
      const page = await context.newPage();
      await installFixtures(page, 'simple', 'true');
      await page.goto(`${dashboard.baseUrl}/`);
      await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });

      await expect(page.getByTestId('right-column-overlay')).toBeVisible();
      await expect(page.getByTestId('right-column')).toBeVisible();
      await expect(page.getByTestId('topbar-activity-feed')).toHaveAttribute('aria-pressed', 'true');
    } finally {
      await closeContextQuietly(context);
    }
  });

  test('the toggle still opens the drawer', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2, hasTouch: true });
    try {
      const page = await context.newPage();
      await installFixtures(page, 'simple');
      await page.goto(`${dashboard.baseUrl}/`);
      await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });

      await page.getByTestId('topbar-activity-feed').click();
      await expect(page.getByTestId('right-column-overlay')).toBeVisible();
      await expect.poll(() => page.evaluate(() => localStorage.getItem('overdeck.ui.sessionFeedSidebarOpen'))).toBe('true');
    } finally {
      await closeContextQuietly(context);
    }
  });
});
