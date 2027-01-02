/**
 * PAN-8481: the switch "Show questions for me in shared chats and issues", on the desktop and on the phone, in light and
 * dark, on an isolated dashboard with its own home: a click writes that home's config.yaml, and a reload shows it.
 * `npm run build` first: the fixture serves the built frontend.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8481';
const LABEL = 'Show questions for me in shared chats and issues';

test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
});

for (const { name, width, phone, theme } of [
  { name: 'desktop', width: 1440, phone: false, theme: 'dark' },
  { name: 'phone', width: 390, phone: true, theme: 'light' },
]) {
  test(`${name} at ${width} px: the switch is off, is saved with a click, and survives a reload`, async ({ browser }) => {
    const config = join(dashboard.home, 'config.yaml');
    const before = existsSync(config) ? readFileSync(config, 'utf8') : null;
    const context = await browser.newContext({ viewport: { width, height: 1000 }, hasTouch: phone, isMobile: phone });
    await context.addInitScript((value) => {
      window.localStorage.setItem('overdeck.ui.theme', value);
      window.localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    }, theme);
    const page = await context.newPage();
    await page.goto(`${dashboard.baseUrl}/settings#anywhere-integrations`);
    const panel = page.locator('[data-component="anywhere-integrations-panel"]');
    const setting = panel.getByRole('switch', { name: LABEL });
    const shot = async (state: string): Promise<void> => {
      await setting.evaluate((element) => element.scrollIntoView({ block: 'center' }));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: `${SHOT_DIR}/${name}-${state}.png` });
    };
    // The first page of a fresh dashboard: a slow machine takes longer than 5 s to show it (PAN-8511).
    await expect(setting).toHaveAttribute('aria-checked', 'false', { timeout: 30_000 });
    await expect(panel.getByText(/Others see one sentence when an answer takes more than 4 hours/)).toBeVisible();
    await shot('off');

    await setting.click();
    await expect(setting).toHaveAttribute('aria-checked', 'true');
    await expect(panel.getByText(/Only you can answer/)).toBeVisible();
    expect(readFileSync(config, 'utf8')).toContain('questions_in_shared_places: true');
    await page.reload();
    await expect(setting).toHaveAttribute('aria-checked', 'true');
    await shot('on');

    // A file that the loader refuses: the switch stays, and the page says why.
    const good = readFileSync(config, 'utf8');
    writeFileSync(config, good.replace('questions_in_shared_places: true', 'questions_in_shared_places: perhaps'));
    await setting.click();
    await expect(panel.getByRole('alert')).toContainText('questions_in_shared_places must be true or false');
    await expect(setting).toHaveAttribute('aria-checked', 'true');
    await shot('error');

    if (before === null) rmSync(config);
    else writeFileSync(config, before);
    await context.close();
  });
}
