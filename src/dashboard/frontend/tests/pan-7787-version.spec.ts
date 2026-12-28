/**
 * PAN-7787: the version beside the name in the top bar, in a real browser.
 *
 * It is on every page, Tab reaches it after the brand, the crumb keeps its room, and it is readable
 * in every theme. Runs against its own isolated dashboard; `npm run build` first.
 */
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { installPainter, lowContrast } from './fixtures/paint.js';
import { openSeededHome, PROJECT_KEY } from './fixtures/project-home.js';
import { setLook } from './fixtures/theme-pages.js';
import { steadyLayout } from './fixtures/token-rate.js';

const { version } = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version: string };
const LINK_NAME = `Version ${version}, open the changelog`;
/** Below this width the version is hidden, so that the crumb keeps its room. */
const SHOWS_FROM = 1360;

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

const link = (page: Page) => page.getByTestId('topbar-version');

/** The crumb texts that do not fit their box. */
const cutCrumbs = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="topbar-crumb"] span:not([aria-hidden])')]
  .filter((span) => span.scrollWidth > span.clientWidth)
  .map((span) => span.textContent));

test('the link is on Home, Work, Settings and a project', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const path of ['/', '/work/board', '/settings', `/command-deck/${PROJECT_KEY}`]) {
    await page.goto(`${dashboard.baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
    const version$ = page.getByTestId('topbar').getByRole('link', { name: LINK_NAME });
    await expect(version$, path).toBeVisible({ timeout: 30_000 });
    await expect(version$, path).toHaveText(`v${version}`);
    await expect(version$, path).toHaveAttribute('href', `https://docs.overdeck.ai/changelog#v${version.replaceAll('.', '-')}`);
    await expect(version$, path).toHaveAttribute('target', '_blank');
  }
});

test('Tab goes from the brand to the link, which shows a focus ring', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', leftColumn: 'open' });
  await installPainter(page);
  await page.getByTestId('topbar-brand').focus();
  await page.keyboard.press('Tab');
  await expect(link(page)).toBeFocused();
  expect(await link(page).evaluate((el) => window.__paint.ring(el))).toBeGreaterThanOrEqual(3);
});

test('the version goes before the crumb gives way', async ({ page }) => {
  // The widest state the bar is measured for: a long project name, low-cost mode and a large rate.
  await page.route('**/api/settings', (route) => (route.request().method() === 'GET'
    ? route.fulfill({ json: { background_ai: { cheap_mode: true } } })
    : route.fallback()));
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', leftColumn: 'open' });
  await expect(page.getByTestId('low-cost-mode-pill')).toBeVisible();
  await page.locator('[data-testid="topbar-crumb"] span').first().evaluate((el) => { el.textContent = 'mind-your-now'; });
  await page.getByTestId('agents-menu-trigger').getByTestId('token-rate-value').evaluate((el) => { el.textContent = '999k/min'; });
  for (const [width, shown] of [[1500, true], [SHOWS_FROM, true], [SHOWS_FROM - 1, false]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await steadyLayout(page);
    await expect(link(page), `version at ${width}`).toBeVisible({ visible: shown });
    expect(await cutCrumbs(page), `cut at ${width} px`).toEqual([]);
  }
});

test('a newer version takes the same place without cutting the crumb', async ({ page }) => {
  await page.route('**/api/version', (route) => route.fulfill({ json: { version, isDev: false, supervisorUrl: null, newerVersion: '999.0.0' } }));
  await page.route('**/api/settings', (route) => (route.request().method() === 'GET'
    ? route.fulfill({ json: { background_ai: { cheap_mode: true } } })
    : route.fallback()));
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', leftColumn: 'open' });
  await page.locator('[data-testid="topbar-crumb"] span').first().evaluate((el) => { el.textContent = 'mind-your-now'; });
  await page.getByTestId('agents-menu-trigger').getByTestId('token-rate-value').evaluate((el) => { el.textContent = '999k/min'; });
  const offer = page.getByTestId('topbar').getByRole('button', { name: 'Version 999.0.0 is available, open the updater' });
  for (const [width, words] of [[1440, 'v999.0.0 available'], [1439, 'Update'], [SHOWS_FROM, 'Update']] as const) {
    await page.setViewportSize({ width, height: 900 });
    await steadyLayout(page);
    await expect(offer.getByText(words), `words at ${width}`).toBeVisible();
    expect(await cutCrumbs(page), `cut at ${width} px`).toEqual([]);
  }
});

// The longest notice the bar shows: offline, and no GitHub read since the start (PAN-7408).
for (const newerVersion of [null, '999.0.0']) {
  test(`beside the network notice the ${newerVersion ? 'newer version' : 'version'} pushes no button out of the window`, async ({ page }) => {
    // The longest words of the notice: an outage that is older than a day.
    const now = Date.now();
    await page.route('**/api/network/status', (route) => route.fulfill({ json: {
      dataMode: { setting: 'normal', low: false, reason: null }, held: null,
      outages: [{ host: 'api.github.com', since: now - 30 * 60 * 60_000, retryAt: now + 60_000 }],
      gitHub: { lastPulseAt: null, nextPulseAt: now + 60_000, failure: null, repositories: {} },
    } }));
    await page.route('**/api/version', (route) => route.fulfill({ json: { version, isDev: false, supervisorUrl: null, newerVersion } }));
    await page.route('**/api/settings', (route) => (route.request().method() === 'GET'
      ? route.fulfill({ json: { background_ai: { cheap_mode: true } } })
      : route.fallback()));
    await openSeededHome(page, dashboard.baseUrl, { theme: 'light', leftColumn: 'open' });
    await expect(page.getByTestId('network-status-chip')).toBeVisible({ timeout: 30_000 });
    await page.locator('[data-testid="topbar-crumb"] span').first().evaluate((el) => { el.textContent = 'mind-your-now'; });
    await page.getByTestId('agents-menu-trigger').getByTestId('token-rate-value').evaluate((el) => { el.textContent = '999k/min'; });
    for (const [width, shown] of [[1760, true], [1759, false], [1500, false], [1440, false], [SHOWS_FROM, false]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await steadyLayout(page);
      await expect(link(page), `version at ${width}`).toBeVisible({ visible: shown });
      expect(await page.getByTestId('topbar').evaluate((bar) => bar.scrollWidth - bar.clientWidth), `overflow at ${width} px`).toBe(0);
      // Narrower than this, the notice alone already cuts a long crumb (PAN-7408).
      if (!shown) continue;
      expect(await cutCrumbs(page), `cut at ${width} px`).toEqual([]);
      // The newer version keeps to its short word here.
      if (newerVersion) await expect(link(page).getByText('Update'), `words at ${width}`).toBeVisible();
    }
  });
}

test('the version reaches 4.5 to 1 in every theme, light and dark', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', leftColumn: 'open' });
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
  await installPainter(page);
  await expect(link(page)).toBeVisible();
  for (const theme of DESIGN_LANGUAGE_IDS) {
    for (const dark of [false, true]) {
      await setLook(page, theme, dark);
      const failures = await lowContrast(page, '[data-testid="topbar-version"]');
      expect(failures, `${theme}, ${dark ? 'dark' : 'light'}\n${failures.join('\n')}`).toEqual([]);
    }
  }
});
