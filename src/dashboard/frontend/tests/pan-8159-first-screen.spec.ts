/**
 * PAN-8159: the first screen of a fresh home has no strip above the top bar. The server is real, with
 * an empty home and without an OpenAI key. `src/App/AppChromeStrips.test.tsx` covers each strip.
 *
 * Some answers are replaced. The fixture is a peer, which never syncs by itself, so `sync-status` is
 * what a primary answers. Claude Code, the health of the host and whether a CLIProxy listens on its
 * port describe this machine, not the home; whether CLIProxy is needed is the server's own answer.
 *
 * `npm run build` first, then: npx playwright test tests/pan-8159-first-screen.spec.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { recordRouteAnswers } from './fixtures/route-answers.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { steadyLayout } from './fixtures/token-rate.js';

test.setTimeout(180_000);

const SHOTS = process.env.FIRST_SCREEN_SCREENSHOT_DIR;
/** What the strips ask the server. The other strips read the event stream. */
const ROUTES = [
  'network/status', 'prerequisites', 'prereqs/installs', 'claude-code/status', 'sync-status', 'settings/codex-auth', 'settings/conversation-search/status',
  'system/health', 'linear-mcp-auth', 'tracker-status', 'cliproxy/status', 'health',
];

let dashboard: IsolatedDashboard;
let userHome: string;
test.beforeAll(async () => {
  userHome = mkdtempSync(path.join(tmpdir(), 'pan-8159-home-'));
  dashboard = await startIsolatedDashboard({ env: { HOME: userHome, OPENAI_API_KEY: '' } });
});
test.afterAll(async () => {
  await dashboard?.stop();
  // The stopped server's children may still write there for a moment.
  rmSync(userHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Opens Home and waits until every route of a strip has answered. `prepare` runs before the page loads. */
async function openHome(
  browser: Browser,
  syncStatus: Record<string, unknown>,
  prepare?: (page: Page) => Promise<void>,
): Promise<{ page: Page; answers: Map<string, unknown> }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: syncStatus }));
  await page.route('**/api/claude-code/status', (route) => route.fulfill({
    json: { found: false, outdated: false, binaryPath: null, version: null, upgrade: null, requirements: [], checkedAt: new Date().toISOString() },
  }));
  await page.route('**/api/system/health', async (route) => {
    const real = await fetchForRoute(route, (response) => response.json() as Promise<{ host: object }>);
    if (real) await route.fulfill({ response: real.response, json: { ...real.body, host: { ...real.body.host, reasons: [] } } });
  });
  // The CLIProxy of this machine would hide the strip, whatever the server says about the need.
  await page.route('**/api/cliproxy/status', async (route) => {
    const real = await fetchForRoute(route, (response) => response.json() as Promise<object>);
    if (real) await route.fulfill({ response: real.response, json: { ...real.body, running: false } });
  });
  const recorded = recordRouteAnswers(page, ROUTES);
  await prepare?.(page);
  await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('topbar')).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => recorded.missing(), { timeout: 60_000 }).toEqual([]);
  await steadyLayout(page);
  return { page, answers: recorded.answers };
}

const row = (page: Page) => page.locator('[data-component="system-notices-row"]');
const topOfBar = async (page: Page) => (await page.getByTestId('topbar').boundingBox())!.y;
async function shoot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

test('the first screen of a fresh home has no strip', async ({ browser }) => {
  const { page, answers } = await openHome(browser, { needed: true, reason: 'never synced', banner: false });
  await shoot(page, 'fresh-home');
  // The server says both as facts: no key is set, and nobody uses CLIProxy.
  expect(answers.get('settings/conversation-search/status')).toMatchObject({ enabled: true, available: false, unavailableKind: 'no-key' });
  expect(answers.get('cliproxy/status')).toMatchObject({ running: false, needed: false });
  await expect(row(page).locator('> *')).toHaveCount(0);
  // The row has a border of 1 px.
  expect(await topOfBar(page)).toBeLessThanOrEqual(1);
  await closeContextQuietly(page.context());
});

test('a strip moves the top bar down, so the check above sees one', async ({ browser }) => {
  const { page } = await openHome(browser, { needed: true, reason: 'changed', banner: true, summary: 'sync hooks' });
  await expect(page.getByTestId('sync-required-banner')).toBeVisible();
  expect(await topOfBar(page)).toBeGreaterThan(10);
  await closeContextQuietly(page.context());
});

test('a page whose first read of /api/health is lost asks again', async ({ browser }) => {
  let lost = 0;
  const { page } = await openHome(browser, { needed: true, reason: 'never synced', banner: false }, async (opening) => {
    await opening.route('**/api/health', (route) => {
      lost += 1;
      return route.abort();
    }, { times: 1 });
  });
  expect(lost).toBe(1);
  await closeContextQuietly(page.context());
});
