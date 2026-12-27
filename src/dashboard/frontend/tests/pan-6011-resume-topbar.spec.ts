/**
 * PAN-6011: the top bar's Resume control, in a real browser, under both
 * design languages.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) and in its own browser context, on
 * the pattern of `pan-5803-restart-recovery-dialog.spec.ts` (the offer
 * fixture) and `pan-5844-resources-page.spec.ts` (pinning the design
 * language). `npm run build` first: the fixture serves the built frontend
 * from `dist`.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import type { BackendRestartRecoverySnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fakeNeedsYouFeeds } from './fixtures/needs-you-feeds.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

// Resolved from the repo root, not cwd: `npx playwright test` runs from
// `src/dashboard/frontend`.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'screenshots', 'pan-6011');
const screenshotPath = (name: string) => path.join(SCREENSHOT_DIR, `${name}.png`);

const SNAPSHOT: BackendRestartRecoverySnapshot = {
  lostAt: '2026-12-01T19:04:00.000Z',
  cause: 'reboot',
  conversations: [
    { name: 'flywheel', title: 'Flywheel', session: 'conv-flywheel', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'opus-5-5', lastActivityAt: '2026-12-01T19:04:00.000Z' },
    { name: 'dialog-handoff', title: 'Boot resume dialog handoff', session: 'conv-4112', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'opus-5-5', lastActivityAt: '2026-12-01T19:03:00.000Z' },
    { name: 'calendar', title: 'Calendar sync rollout', session: 'conv-4087', projectKey: 'myn', projectName: 'Mind Your Now', harness: 'codex', model: 'gpt-5.6', lastActivityAt: '2026-12-01T19:02:00.000Z' },
  ],
  agents: [
    { id: 'agent-min-1151', issueId: 'MIN-1151', label: 'MIN-1151 work agent', role: 'work', session: 'agent-min-1151', projectKey: 'myn', projectName: 'Mind Your Now', harness: 'claude-code', model: 'sonnet-5-5', lastActivityAt: '2026-12-01T19:00:00.000Z' },
  ],
  run: null,
  notListed: [],
  pressure: { band: 'ok', availableBytes: 38.4 * 1024 ** 3 },
};

const EMPTY_SNAPSHOT: BackendRestartRecoverySnapshot = {
  lostAt: null,
  cause: 'reboot',
  conversations: [],
  agents: [],
  run: null,
};

async function pinTheme(page: Page, theme: 'broadsheet' | 'ledger'): Promise<void> {
  // reconcileFromServer (hooks/useDesignLanguage.ts) overwrites localStorage
  // with the server's ui.theme, so both must agree on the theme under test.
  await page.addInitScript((t) => localStorage.setItem('overdeck.ui.designLanguage', t), theme);
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({ response, json: { ...json, ui: { ...json.ui, theme } } });
  });
}

async function stubOffer(page: Page, snapshot: BackendRestartRecoverySnapshot): Promise<void> {
  await fakeNeedsYouFeeds(page, { backendRestart: snapshot });
  await page.route(/\/api\/backend-restart-recovery\/(resume-all|later|dismiss|stop)$/, (route) => route.fulfill({ status: 202, json: { started: true } }));
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6011 top-bar Resume control', () => {
  for (const theme of ['broadsheet', 'ledger'] as const) {
    test(`shows Resume 4 under ${theme} with an offer`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await pinTheme(page, theme);
      await stubOffer(page, SNAPSHOT);
      // Pre-seed the seen incident so the dialog's scrim does not cover the bar.
      await page.addInitScript((id) => localStorage.setItem('overdeck.restartRecovery.seenIncident', id), `reboot:${SNAPSHOT.lostAt}`);
      await page.goto(`${dashboard.baseUrl}/`);
      const button = page.getByTestId('topbar-resume-offer');
      await expect(button).toBeVisible({ timeout: 30_000 });
      await expect(button).toContainText('Resume');
      await expect(button).toContainText('4');
      await page.getByTestId('topbar').screenshot({ path: screenshotPath(`topbar-${theme}-offer`) });
      await closeContextQuietly(context);
    });

    test(`shows no Resume control under ${theme} without an offer`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await pinTheme(page, theme);
      await stubOffer(page, EMPTY_SNAPSHOT);
      await page.goto(`${dashboard.baseUrl}/`);
      await expect(page.getByTestId('topbar-brand')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('topbar-resume-offer')).toHaveCount(0);
      await page.getByTestId('topbar').screenshot({ path: screenshotPath(`topbar-${theme}-none`) });
      await closeContextQuietly(context);
    });
  }

  test('X keeps the selection, and the top bar reopens the dialog with it kept', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await stubOffer(page, SNAPSHOT);
    await page.goto(`${dashboard.baseUrl}/`);
    const dialog = page.getByRole('dialog', { name: 'Resume what was running before the restart?' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole('checkbox', { name: 'Calendar sync rollout', exact: true }).click();
    await dialog.getByRole('button', { name: 'Close, decide later' }).click();
    await expect(dialog).toBeHidden();
    const button = page.getByTestId('topbar-resume-offer');
    await expect(button).toBeVisible();
    await button.click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'Calendar sync rollout', exact: true })).not.toBeChecked();
    await expect(dialog.getByRole('button', { name: /Resume 3 selected/ })).toBeVisible();
    await closeContextQuietly(context);
  });

  test('opens a seen incident from the top bar', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await stubOffer(page, SNAPSHOT);
    await page.addInitScript((id) => localStorage.setItem('overdeck.restartRecovery.seenIncident', id), `reboot:${SNAPSHOT.lostAt}`);
    await page.goto(`${dashboard.baseUrl}/`);
    const dialog = page.getByRole('dialog', { name: 'Resume what was running before the restart?' });
    await expect(page.getByTestId('topbar-resume-offer')).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toBeHidden();
    await page.getByTestId('topbar-resume-offer').click();
    await expect(dialog).toBeVisible();
    await closeContextQuietly(context);
  });
});
