/**
 * PAN-8186 WI-3: create, pause, archive and restore a managed bot on the Bots page, at desktop and
 * phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a
 * throwaway `OVERDECK_HOME`, so nothing here reaches the operator's dashboard.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8186';
let dashboard: IsolatedDashboard | null = null;

test.setTimeout(180_000);
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  mkdirSync(SHOT_DIR, { recursive: true });
});
test.afterAll(async () => {
  await dashboard?.stop();
  dashboard = null;
});

for (const { name, width } of [{ name: 'Desktop bot', width: 1280 }, { name: 'Phone bot', width: 390 }]) {
  test(`${name}: cancel, create, pause, archive and restore at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    const create = page.getByRole('button', { name: 'Create a bot', exact: true });
    await expect(create).toBeEnabled({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Connect a bot', exact: true })).toBeVisible();
    const row = page.getByTestId('managed-bot-row').filter({ hasText: name });

    await create.press('Enter');
    const form = page.getByRole('form', { name: 'Create a bot' });
    await expect(form.getByLabel('Name', { exact: true })).toBeFocused();
    await page.keyboard.type(name);
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await expect(row).toHaveCount(0);

    await create.press('Enter');
    await form.getByRole('button', { name: 'Create bot' }).click();
    await expect(form.getByText('Give the bot a name.')).toBeVisible();
    await page.keyboard.type(name);
    // A model picked here keeps the test free of the machine's default model.
    await form.getByRole('button', { name: /^Model / }).click();
    await form.getByRole('button', { name: /^Claude Haiku 5\.5 \(/ }).click();
    await expect(form.getByTestId('managed-bot-preview')).toContainText('claude-haiku-5-5');
    await expect(form.getByTestId('managed-bot-preview')).toContainText('(this computer)');
    await shot('form');
    await form.getByRole('button', { name: 'Create bot' }).click();
    await expect(row).toBeVisible();
    await expect(page.getByText(new RegExp(`^${name} is saved on `))).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    await row.getByRole('button', { name: `Pause ${name}` }).press('Enter');
    await expect(row).toHaveAttribute('data-status', 'paused');
    await expect(row.getByRole('button', { name: `Resume ${name}` })).toBeFocused();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(row).toHaveAttribute('data-status', 'paused', { timeout: 30_000 });
    await shot('paused');

    await row.getByRole('button', { name: `Archive ${name}` }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Archive' }).press('Enter');
    await expect(row).toHaveCount(0);
    await page.getByRole('button', { name: /^Show archived/ }).press('Enter');
    await row.getByRole('button', { name: `Restore ${name}` }).press('Enter');
    await expect(page.getByText(`${name} is restored. It is still paused.`)).toBeVisible();

    await context.setOffline(true);
    await expect(page.getByTestId('managed-bots').getByText(/This list may be old/)).toBeVisible({ timeout: 20_000 });
    await expect(row).toBeVisible();
    await shot('offline');
    await context.close();
  });
}
