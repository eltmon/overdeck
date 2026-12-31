/**
 * PAN-7787: the version beside the name in the top bar, in a real browser.
 *
 * It is on every page, Tab reaches it after the brand, and it is readable in every theme. It shows
 * from 900 px up and pushes nothing out of the bar (PAN-8327). Runs against its own isolated
 * dashboard; `npm run build` first. To save the pictures of the bar:
 *   VERSION_SCREENSHOT_DIR=<dir> npx playwright test tests/pan-7787-version.spec.ts
 */
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { installPainter, lowContrast } from './fixtures/paint.js';
import { openSeededHome, PROJECT_KEY } from './fixtures/project-home.js';
import { setLook } from './fixtures/theme-pages.js';
import { steadyLayout } from './fixtures/token-rate.js';

const { version } = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version: string };
const LINK_NAME = `Version ${version}, open the changelog`;
const CANARY = '0.102.0-canary.12';
const SHOTS = process.env.VERSION_SCREENSHOT_DIR;
const WIDTHS = [900, 1024, 1280, 1360, 1440] as const;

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

/**
 * The widest state the bar is measured for: a long project name, low-cost mode, a large rate and,
 * with `notice`, the longest words of the network notice (an outage older than a day, PAN-7408).
 */
async function openFullBar(page: Page, { notice = false, running = version, newerVersion = null as string | null, theme = 'light' as 'light' | 'dark' } = {}) {
  const now = Date.now();
  if (notice) {
    await page.route('**/api/network/status', (route) => route.fulfill({ json: {
      dataMode: { setting: 'normal', low: false, reason: null }, held: null,
      outages: [{ host: 'api.github.com', since: now - 30 * 60 * 60_000, retryAt: now + 60_000 }],
      gitHub: { lastPulseAt: null, nextPulseAt: now + 60_000, failure: null, repositories: {} },
    } }));
  }
  await page.route('**/api/version', (route) => route.fulfill({ json: { version: running, isDev: false, supervisorUrl: null, newerVersion } }));
  await page.route('**/api/settings', (route) => (route.request().method() === 'GET'
    ? route.fulfill({ json: { background_ai: { cheap_mode: true } } })
    : route.fallback()));
  await openSeededHome(page, dashboard.baseUrl, { theme, leftColumn: 'open' });
  await expect(page.getByTestId('low-cost-mode-pill')).toBeVisible();
  if (notice) await expect(page.getByTestId('network-status-chip')).toBeVisible({ timeout: 30_000 });
  await expect(link(page)).toHaveAttribute('title', new RegExp((newerVersion === null ? running : `You run ${running}`).replaceAll('.', '\\.')));
  await page.locator('[data-testid="topbar-crumb"] span').first().evaluate((el) => { el.textContent = 'mind-your-now'; });
  await page.getByTestId('agents-menu-trigger').getByTestId('token-rate-value').evaluate((el) => { el.textContent = '999k/min'; });
}

async function resize(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await steadyLayout(page);
}

/**
 * The parts of the bar from left to right: what overlaps the part before it, and how far the last one
 * reaches into the bar's 12 px padding.
 */
const barFaults = (page: Page) => page.getByTestId('topbar').evaluate((bar) => {
  const part = (id: string) => bar.querySelector(`[data-testid="${id}"]`);
  const signs = [...bar.lastElementChild!.children]
    .flatMap((el) => (el.getAttribute('data-testid') === 'topbar-exception-chips' ? [...el.children] : [el]));
  const boxes = [part('topbar-brand'), part('topbar-version'), part('topbar-crumb'), part('topbar-search'), ...signs]
    .filter((el): el is Element => el !== null && el.getBoundingClientRect().width > 0)
    .map((el) => {
      // A crumb text that does not shrink reaches out of the crumb's own box.
      const own = el.getAttribute('data-testid') === 'topbar-crumb' ? [el, ...el.children] : [el];
      return {
        name: el.getAttribute('data-testid') ?? el.querySelector('[data-testid]')?.getAttribute('data-testid') ?? el.textContent,
        left: el.getBoundingClientRect().left,
        right: Math.max(...own.map((node) => node.getBoundingClientRect().right)),
      };
    });
  const faults = boxes.slice(1)
    .flatMap((box, i) => (box.left < boxes[i]!.right - 0.5 ? [`${boxes[i]!.name} overlaps ${box.name} by ${Math.round(boxes[i]!.right - box.left)} px`] : []));
  const beyond = boxes.at(-1)!.right - (bar.getBoundingClientRect().right - 12);
  if (beyond > 0.5) faults.push(`${boxes.at(-1)!.name} ends ${Math.round(beyond)} px into the padding`);
  return faults;
});

const SIGNS = ['topbar-search', 'agents-menu-trigger', 'flywheel-needs-you-indicator', 'low-cost-mode-pill', 'system-health-pill', 'topbar-tts', 'topbar-theme', 'topbar-activity-feed'];

/** The version's text does not fit its box. */
const isCut = (page: Page) => link(page).evaluate((el) => el.scrollWidth > el.clientWidth);

/** With `VERSION_SCREENSHOT_DIR`, the bar in light, and in dark when `both`. */
async function savePictures(page: Page, name: string, both: boolean) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const bar = page.getByTestId('topbar');
  await bar.screenshot({ path: path.join(SHOTS, `${name}-light.png`) });
  if (!both) return;
  await page.getByTestId('topbar-theme').click();
  await steadyLayout(page);
  await bar.screenshot({ path: path.join(SHOTS, `${name}-dark.png`) });
  await page.getByTestId('topbar-theme').click();
}

for (const notice of [false, true]) {
  for (const [kind, running, newerVersion] of [['version', version, null], ['newer version', version, '999.0.0'], ['canary', CANARY, null]] as const) {
    test(`the ${kind} shows from 900 px ${notice ? 'beside the network notice' : 'in a quiet bar'} and nothing overlaps`, async ({ page }) => {
      await openFullBar(page, { notice, running, newerVersion });
      for (const width of WIDTHS) {
        await resize(page, width);
        const at = `at ${width} px`;
        await expect(link(page), `version ${at}`).toBeVisible();
        if (newerVersion !== null) {
          const words = width >= 1440 && !notice ? `v${newerVersion} available` : 'Update';
          await expect(link(page).getByText(words), `words ${at}`).toBeVisible();
          expect(await isCut(page), `"${words}" cut ${at}`).toBe(false);
        } else {
          await expect(link(page), `words ${at}`).toHaveText(`v${running}`);
          // A canary's long version is cut; the tooltip has all of it.
          expect(await isCut(page), `cut ${at}`).toBe(running === CANARY && (width < 1360 || notice));
        }
        expect(await barFaults(page), at).toEqual([]);
        for (const sign of notice ? [...SIGNS, 'network-status-chip'] : SIGNS) await expect(page.getByTestId(sign), `${sign} ${at}`).toBeVisible();
        // Narrower than this, the notice alone already cuts a long crumb (PAN-7408).
        if (!notice || width >= 1280) expect(await cutCrumbs(page), `crumb cut ${at}`).toEqual([]);
        if (kind === 'version') await savePictures(page, `${notice ? 'notice' : 'quiet'}-${width}`, width === 1280);
      }
    });
  }
}

test('a long title gives way before the search box', async ({ page }) => {
  await openFullBar(page);
  const title = 'Move the calendar sync rollout to the new webhook-fed reader';
  expect(title).toHaveLength(60);
  await page.locator('[data-testid="topbar-crumb"] span').last().evaluate((el, text) => { el.textContent = text; }, title);
  for (const [width, searchAtLeast] of [[900, 85], [1440, 200]] as const) {
    await resize(page, width);
    expect(await cutCrumbs(page), `title cut at ${width} px`).toEqual([title]);
    expect((await page.getByTestId('topbar-search').boundingBox())!.width, `search box at ${width} px`).toBeGreaterThanOrEqual(searchAtLeast);
    expect(await barFaults(page), `at ${width} px`).toEqual([]);
  }
});

test('on a phone the agents button leaves the search icon free beside To approve', async ({ page }) => {
  const entries = Array.from({ length: 12 }, (_, i) => ({ id: `m-${i}`, files: [] }));
  await page.route('**/api/to-approve', (route) => route.fulfill({ json: { entries, decided: [], othersCanWrite: true, noticeSeen: true } }));
  await openFullBar(page);
  await expect(page.getByTestId('to-approve-indicator')).toBeVisible({ timeout: 30_000 });
  await resize(page, 390);
  const icon = (await page.getByTestId('topbar-search').locator('svg').boundingBox())!;
  const agents = (await page.getByTestId('agents-menu-trigger').boundingBox())!;
  // The bar is full here, and the button has always taken the last 3 px of the icon's 16 px box.
  expect(icon.x + icon.width - agents.x, 'px of the search icon under the agents button').toBeLessThanOrEqual(3);
});

test('below 900 px the version is in Help, and Help has it in a wide window too', async ({ page }) => {
  await openFullBar(page);
  const inHelp = page.getByTestId('left-column-version');
  await resize(page, 899);
  await expect(link(page)).toBeHidden();
  await page.getByTestId('topbar-open-navigation').click();
  await page.getByTestId('left-menu-help').click();
  await expect(inHelp).toBeVisible();
  await expect(inHelp).toContainText(`v${version}`);

  await resize(page, 1280);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByTestId('left-menu-help').click();
  await expect(inHelp).toContainText(`v${version}`);
});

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
