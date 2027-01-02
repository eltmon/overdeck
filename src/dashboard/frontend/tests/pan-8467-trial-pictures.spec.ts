// playwright-ci: exclude takes pictures for the operator; pan-8467-trial.spec.ts has the checks
/**
 * PAN-8467: the two entries of a trial, the trial with its line, its end and a kept trial, in pictures of a running
 * dashboard. `npm run build` first. The pictures go to docs/design/pan-8158/trial/<width>-<state>.png.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { openTrial, startOwnOverdeck, WISH } from './fixtures/trial-journey.js';

const FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-8158/trial');
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;

test.setTimeout(240_000);

let root: string;
let dashboard: IsolatedDashboard | null = null;

test.beforeEach(() => {
  mkdirSync(FOLDER, { recursive: true });
  root = mkdtempSync(join(tmpdir(), 'pan-8467-pictures-'));
});
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = null;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

for (const viewport of VIEWPORTS) {
  test(`the states at ${viewport.width} px`, async ({ browser }) => {
    ({ dashboard } = await startOwnOverdeck(root));
    const page = await (await browser.newContext({ viewport })).newPage();
    const shoot = async (shown: Page, state: string) => {
      await shown.evaluate(() => document.fonts.ready);
      expect(await shown.evaluate(() => document.documentElement.scrollWidth), state).toBe(viewport.width);
      await shown.screenshot({ path: join(FOLDER, `${viewport.width}-${state}.png`), animations: 'disabled', caret: 'hide' });
    };
    await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('home-composer-input')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('main .animate-pulse, main [class*="skeleton"]')).toHaveCount(0, { timeout: 30_000 });

    await page.keyboard.press('Control+k');
    await page.getByPlaceholder('Search Overdeck').fill('first day');
    await expect(page.getByRole('option', { name: 'Try the first day' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Searching' })).toHaveCount(0, { timeout: 30_000 });
    await shoot(page, '01-search-window');
    await page.keyboard.press('Escape');
    await expect(page.getByPlaceholder('Search Overdeck')).toHaveCount(0);

    // It stays open on a narrow page.
    if (viewport.width < 900) await page.getByTestId('topbar-open-navigation').click();
    await page.getByTestId('left-menu-help').click();
    await expect(page.getByTestId('left-menu-trial-start')).toBeVisible();
    await shoot(page, '02-help-menu');
    await page.keyboard.press('Escape');

    const trial = await openTrial(page, 'Try the first day');
    await expect(trial.getByText('You need a Claude, ChatGPT or Google account. We ask for it next.')).toBeVisible({ timeout: 60_000 });
    await shoot(trial, '03-the-trial');
    await trial.getByTestId('home-composer-input').click();
    await trial.keyboard.type(WISH);
    await trial.keyboard.press('Enter');
    await expect(trial.getByRole('heading', { level: 1, name: 'Which account do you have?' })).toBeVisible({ timeout: 60_000 });
    await trial.getByRole('button', { name: 'End the trial' }).click();
    await expect(trial.getByRole('alertdialog', { name: 'Your trial has ended' })).toBeVisible({ timeout: 60_000 });
    await shoot(trial, '04-its-end');
    await trial.getByRole('button', { name: 'Keep it' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0, { timeout: 30_000 });

    await page.getByTestId('left-menu-help').click();
    await expect(page.getByTestId('left-menu-trial-delete')).toBeVisible();
    await shoot(page, '05-a-kept-trial');
    await closeContextQuietly(page.context());
  });
}
