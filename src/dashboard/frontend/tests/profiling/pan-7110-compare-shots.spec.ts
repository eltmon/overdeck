// playwright-ci: exclude local screenshots of the PAN-7110 list beside mockup column B
/**
 * PAN-7110 WI-13: paired screenshots of the built list and of mockup column
 * B, state by state, for docs/design/pan-7110/comparison.md. Run
 * `npm run build` first. The mockup is not on main, so extract it first:
 *
 *   git show d8b0dccac13:docs/design/mockups/conversation-tree/index.html > <dir>/index.html
 *   PAN_7110_MOCKUP=<dir>/index.html PAN_7110_SHOTS=<out dir> \
 *     npx playwright test tests/profiling/pan-7110-compare-shots.spec.ts
 *
 * Each grid image holds one look and mode: a row per width and archived
 * state, the list on the left and column B on the right. Every browser here
 * is a fresh, isolated context.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from '../fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from '../fixtures/snapshot-cache.js';
import { threadArchivedRows, threadRows, THREAD_PROJECT } from '../fixtures/conversation-thread-rows.js';
import { pollStatusRoutes } from '../fixtures/page-status.js';

const MOCKUP = process.env.PAN_7110_MOCKUP ?? '';
const OUT = process.env.PAN_7110_SHOTS ?? '';
const LOOKS = ['broadsheet', 'ledger'] as const;
const MODES = ['light', 'dark'] as const;
const WIDTHS = [240, 320, 420] as const;

let dashboard: IsolatedDashboard;
test.describe.configure({ mode: 'serial' });
test.setTimeout(900_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

async function routeReads(page: Page) {
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [THREAD_PROJECT] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: threadRows() }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/*/archived-children', (route) => route.fulfill({ json: { conversations: threadArchivedRows() } }));
}

const frames = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

async function setLookMode(page: Page, look: string, mode: string) {
  await page.evaluate(([theme, dark]) => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle('dark', dark === 'dark');
  }, [look, mode]);
}

async function mockupPage(browser: Browser, width: number) {
  // Always wide: below 760 px the mockup shows one panel; its own 390 px setting draws the phone frame.
  void width;
  const context = await browser.newContext({ viewport: { width: 1500, height: 1400 } });
  const page = await context.newPage();
  await page.goto(`file://${MOCKUP}`);
  await page.evaluate(() => document.fonts.ready);
  return { context, page };
}

async function setMockup(page: Page, look: string, mode: string, width: number, archivedOpen: boolean) {
  for (const [name, value] of [['look', look], ['dark', String(mode === 'dark')], ['width', String(width)]] as const) {
    const button = page.locator(`button[data-set="${name}"][data-v="${value}"]`);
    if (await button.count()) await button.first().click();
  }
  const panel = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'B · Thread' }) });
  const line = panel.locator('.archline').first();
  if ((await line.getAttribute('aria-expanded')) !== String(archivedOpen)) await line.click();
  await page.evaluate(frames);
  return panel.locator('.frame');
}

async function grid(browser: Browser, file: string, title: string, rows: Array<{ label: string; app: Buffer; mock: Buffer }>) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const img = (b: Buffer) => `<img src="data:image/png;base64,${b.toString('base64')}">`;
  await page.setContent(`<style>body{font:14px system-ui;margin:12px}td{vertical-align:top;padding:6px}img{display:block;max-height:1300px}</style>
    <h1>${title}</h1><table><tr><th></th><th>Branch</th><th>Mockup column B</th></tr>
    ${rows.map((r) => `<tr><td>${r.label}</td><td>${img(r.app)}</td><td>${img(r.mock)}</td></tr>`).join('')}</table>`);
  await page.screenshot({ path: join(OUT, file), fullPage: true });
  await context.close();
}

test('desktop pairs for each look, mode, width and archived state', async ({ browser }) => {
  expect(MOCKUP && OUT, 'set PAN_7110_MOCKUP and PAN_7110_SHOTS').toBeTruthy();
  mkdirSync(OUT, { recursive: true });
  for (const look of LOOKS) {
    for (const mode of MODES) {
      const rows: Array<{ label: string; app: Buffer; mock: Buffer }> = [];
      const context = await browser.newContext({ viewport: { width: 1440, height: 1400 } });
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all');
        localStorage.setItem('overdeck:bots-hint-seen', '1');
      });
      await routeReads(page);
      await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-conversation-name="exp0"]')).toBeVisible({ timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready);
      await setLookMode(page, look, mode);
      const mock = await mockupPage(browser, 320);
      for (const width of WIDTHS) {
        for (const archivedOpen of [false, true]) {
          await page.getByTestId('left-column-lists').evaluate((el, w) => { el.style.width = `${w}px`; el.style.minWidth = `${w}px`; el.style.maxWidth = `${w}px`; }, width);
          const line = page.locator('[data-row-kind="archive-line"][data-archive-parent="views0"]');
          if ((await line.getAttribute('aria-expanded')) !== String(archivedOpen)) await line.click();
          if (archivedOpen) await expect(page.locator('[data-row-kind="archived"]')).toHaveCount(2);
          await page.mouse.move(1200, 50);
          await page.evaluate(frames);
          const app = await page.locator('[data-component="conversation-list-rows"]').screenshot({ animations: 'disabled' });
          const frame = await setMockup(mock.page, look, mode, width, archivedOpen);
          const mockShot = await frame.screenshot({ animations: 'disabled' });
          rows.push({ label: `${width} px, archived ${archivedOpen ? 'open' : 'closed'}`, app, mock: mockShot });
        }
      }
      await mock.context.close();
      await context.close();
      await grid(browser, `desktop-${look}-${mode}.png`, `${look}, ${mode}`, rows);
    }
  }
});

test('phone pairs at 390 px for each look, mode and archived state', async ({ browser }) => {
  expect(MOCKUP && OUT, 'set PAN_7110_MOCKUP and PAN_7110_SHOTS').toBeTruthy();
  const rows: Array<{ label: string; app: Buffer; mock: Buffer }> = [];
  for (const look of LOOKS) {
    for (const mode of MODES) {
      const context = await browser.newContext({ viewport: { width: 390, height: 1400 }, hasTouch: true, isMobile: true });
      await context.addInitScript((key) => {
        sessionStorage.setItem('overdeck.logoSting.played', '1');
        localStorage.setItem('pan-mobile-expanded-projects', JSON.stringify([key]));
      }, THREAD_PROJECT.key);
      const page = await context.newPage();
      await routeReads(page);
      await page.goto(`${dashboard.baseUrl}/m?tab=conversations`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-conversation-name="exp3"]')).toBeVisible({ timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready);
      await setLookMode(page, look, mode);
      const mock = await mockupPage(browser, 390);
      for (const archivedOpen of [false, true]) {
        const line = page.locator('[data-row-kind="archive-line"]');
        if ((await line.getAttribute('aria-expanded')) !== String(archivedOpen)) await line.tap();
        if (archivedOpen) await expect(page.locator('[data-row-kind="archived"]')).toHaveCount(2);
        await page.evaluate(frames);
        const app = await page.locator('[role="tree"]').first().screenshot({ animations: 'disabled' });
        const frame = await setMockup(mock.page, look, mode, 390, archivedOpen);
        rows.push({ label: `${look} ${mode}, archived ${archivedOpen ? 'open' : 'closed'}`, app, mock: await frame.screenshot({ animations: 'disabled' }) });
      }
      await mock.context.close();
      await context.close();
    }
  }
  await grid(browser, 'phone-390.png', 'phone, 390 px', rows);
});
