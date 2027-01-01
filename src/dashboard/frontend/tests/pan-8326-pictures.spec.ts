// playwright-ci: exclude takes pictures for the operator; pan-8326-simple-view.spec.ts has the checks
/**
 * PAN-8326: the way back to the simple view, the line about questions and the offer, in pictures of a running
 * dashboard. `npm run build` first. The pictures go to docs/design/pan-8158/back/<width>-<state>.png.
 *
 * Only the two questions are faked.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { startLongAway } from './fixtures/long-away-home.js';
import { fakeNeedsYouFeeds, waitingQuestion } from './fixtures/needs-you-feeds.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';

const FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-8158/back');
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;

test.setTimeout(240_000);

let root: string;
let dashboard: IsolatedDashboard | null = null;

test.beforeEach(() => {
  mkdirSync(FOLDER, { recursive: true });
  root = mkdtempSync(join(tmpdir(), 'pan-8326-pictures-'));
});
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = null;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

for (const viewport of VIEWPORTS) {
  test(`the states at ${viewport.width} px`, async ({ browser }) => {
    dashboard = await startLongAway(root, 61);
    const page = await (await browser.newContext({ viewport })).newPage();
    const shoot = async (state: string) => {
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), state).toBe(viewport.width);
      await page.screenshot({ path: join(FOLDER, `${viewport.width}-${state}.png`), animations: 'disabled', caret: 'hide' });
    };
    await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('home-simple-offer')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('main .animate-pulse, main [class*="skeleton"]')).toHaveCount(0, { timeout: 30_000 });
    await shoot('01-offer');

    await page.keyboard.press('Control+k');
    await page.getByPlaceholder('Search Overdeck').fill('simple view');
    await expect(page.getByRole('option', { name: /Back to the simple view/ })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Searching' })).toHaveCount(0, { timeout: 30_000 });
    await shoot('02-search-window');
    await page.keyboard.press('Escape');
    await expect(page.getByPlaceholder('Search Overdeck')).toHaveCount(0);

    if (viewport.width < 900) await page.getByTestId('topbar-open-navigation').click();
    await page.getByTestId('left-menu-help').click();
    await expect(page.getByTestId('left-menu-simple-view')).toBeVisible();
    await shoot('03-help-menu');

    await fakeNeedsYouFeeds(page, { pendingInput: [waitingQuestion('garden'), waitingQuestion('game')] });
    await page.getByTestId('left-menu-simple-view').click();
    await expect(page.locator('[data-component="simple-home"]')).toBeVisible({ timeout: 30_000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: '2 questions wait for you' })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-component="simple-home"]')).toContainText('You are signed in with Claude.', { timeout: 30_000 });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await shoot('04-questions');
    await closeContextQuietly(page.context());
  });
}
