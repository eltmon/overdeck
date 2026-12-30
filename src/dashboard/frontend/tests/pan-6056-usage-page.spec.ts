/**
 * The Usage page end to end (PAN-6056 WI-27).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011), as pan-6033-home-sheet.spec.ts
 * does. `npm run build` first: the fixture serves the built frontend from
 * `dist`.
 *
 * Data: the server reads a fake `HOME` whose `~/.overdeck/costs/events.jsonl`
 * is `tests/fixtures/usage/events.jsonl` moved so it ends six hours ago, and
 * publishes the `pooled.json` plan-usage fixture (a Max 20x + Pro Claude pool,
 * a Codex pool with a $0 credit cap) through OVERDECK_PLAN_USAGE_FIXTURE.
 * Experimental features stay off.
 *
 * Set PAN_6056_SCREENSHOTS=<dir> to save one PNG per mockup state named in the
 * PRD header (u-limits, u-cost, …); nothing is written by default.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(180_000);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const SCREENSHOT_DIR = process.env.PAN_6056_SCREENSHOTS;
const FIXTURE_ANCHOR = Date.parse('2026-12-05T12:00:00.000Z');

const PREREQUISITES = {
  platform: 'linux',
  allRequiredFound: true,
  checks: [
    { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
  ],
  auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null },
  memory: { availableGb: 31.2, warnGb: 4, low: false },
};

let dashboard: IsolatedDashboard;
let scratch: string;

function writeShiftedArchive(home: string): void {
  const shift = Date.now() - 6 * 60 * 60 * 1000 - FIXTURE_ANCHOR;
  const lines = readFileSync(path.join(REPO_ROOT, 'tests/fixtures/usage/events.jsonl'), 'utf8').trim().split('\n').map((line) => {
    const event = JSON.parse(line) as { ts?: string };
    if (event.ts) event.ts = new Date(Date.parse(event.ts) + shift).toISOString();
    return JSON.stringify(event);
  });
  mkdirSync(path.join(home, '.overdeck', 'costs'), { recursive: true });
  writeFileSync(path.join(home, '.overdeck', 'costs', 'events.jsonl'), lines.join('\n') + '\n');
}

test.beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), 'pan-6056-uat-'));
  const home = path.join(scratch, 'home');
  writeShiftedArchive(home);
  const planUsage = path.join(scratch, 'plan-usage');
  mkdirSync(planUsage, { recursive: true });
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'tests/fixtures/plan-usage/generate.mjs'), planUsage]);
  dashboard = await startIsolatedDashboard({
    env: { HOME: home, OVERDECK_PLAN_USAGE_FIXTURE: path.join(planUsage, 'pooled.json') },
  });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

async function prepare(page: Page, unit: 'used' | 'left' = 'used'): Promise<void> {
  await page.addInitScript(({ unitPref }) => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.planUsage', JSON.stringify({ unit: unitPref, mode: 'compact', hidden: [] }));
  }, { unitPref: unit });
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: PREREQUISITES }));
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.waitForTimeout(350); // let toggle and menu transitions settle

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), fullPage: true });
}

async function openUsage(page: Page, query: string): Promise<void> {
  await page.goto(`${dashboard.baseUrl}/usage?${query}`);
  await expect(page.getByTestId('usage-page')).toBeVisible({ timeout: 30_000 });
}

test.describe('PAN-6056 Usage page', () => {
  test('/costs lands on the Cost view with Experimental features off', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await prepare(page);
    await page.goto(`${dashboard.baseUrl}/costs`);
    await expect(page).toHaveURL(/\/usage\?metric=cost$/, { timeout: 30_000 });
    await expect(page.getByTestId('usage-total')).toBeVisible({ timeout: 30_000 });
    await context.close();
  });

  test('Limits shows a pooled Claude bar with two segments', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await prepare(page);
    await openUsage(page, 'metric=limits');
    const session = page.getByTestId('limits-section-claude').getByTestId('limit-card-session');
    await expect(session.locator('[data-testid^="pool-segment-"]')).toHaveCount(2, { timeout: 30_000 });
    await expect(page.getByTestId('credits-zero-cap-codex:pool:work')).toBeVisible();
    await shot(page, 'u-limits');

    await session.getByTestId('pool-segment-claude:pool:alt').hover();
    await expect(page.getByTestId('segment-popover')).toBeVisible();
    await shot(page, 'u-limits-hover');

    // Near limit: the Codex pool is at 82 % (warning colour); move away so the popover closes.
    await page.mouse.move(5, 5);
    await expect(page.getByTestId('segment-popover')).toHaveCount(0);
    const codexSession = page.getByTestId('limits-section-codex').getByTestId('limit-card-session');
    await expect(codexSession.locator('.text-warning')).toBeVisible();
    await codexSession.screenshot({ path: SCREENSHOT_DIR ? path.join(SCREENSHOT_DIR, 'u-limits-near.png') : path.join(scratch, 'near.png') });
    await context.close();

    const leftContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const leftPage = await leftContext.newPage();
    await prepare(leftPage, 'left');
    await openUsage(leftPage, 'metric=limits');
    await expect(leftPage.getByTestId('limits-section-claude')).toBeVisible({ timeout: 30_000 });
    await expect(leftPage.getByTestId('limits-section-claude').getByText('left').first()).toBeVisible();
    await leftPage.getByTestId('limits-section-codex').scrollIntoViewIfNeeded();
    await shot(leftPage, 'u-limits-left');
    await leftContext.close();
  });

  test('Cost and Tokens: periods, breakdowns, dialogs and menus', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await prepare(page);
    await openUsage(page, 'metric=cost&period=30d');
    await expect(page.getByTestId('usage-total')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('img', { name: 'Daily cost' })).toBeVisible();
    await shot(page, 'u-cost');

    const chart = page.getByRole('img', { name: 'Daily cost' });
    const box = (await chart.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5);
    await page.waitForTimeout(300);
    await shot(page, 'u-cost-tip');
    await page.mouse.move(5, 5);

    await page.getByRole('tablist', { name: 'Period' }).getByRole('tab', { name: 'Past 24h' }).click();
    await expect(page.getByRole('img', { name: 'Hourly cost' })).toBeVisible({ timeout: 30_000 });
    await shot(page, 'u-24h');

    await page.getByRole('tablist', { name: 'Period' }).getByRole('tab', { name: '30 days' }).click();
    await expect(page.getByRole('img', { name: 'Daily cost' })).toBeVisible({ timeout: 30_000 });

    const breakdown = page.getByTestId('usage-breakdown');
    await breakdown.scrollIntoViewIfNeeded();
    await shot(page, 'u-model-table');

    await breakdown.getByRole('tab', { name: 'Project' }).click();
    await expect(breakdown.locator('[data-testid^="breakdown-project-"]').first()).toBeVisible();
    await shot(page, 'u-project');

    await breakdown.getByRole('tab', { name: 'Issue' }).click();
    await expect(breakdown.getByTestId('breakdown-issue-PAN-101')).toBeVisible();
    await expect(breakdown.getByRole('tab', { name: 'Issue' })).toHaveAttribute('aria-selected', 'true');
    await expect(breakdown.getByRole('tab', { name: 'Project' })).toHaveAttribute('aria-selected', 'false');
    await shot(page, 'u-issue');

    await breakdown.getByRole('tab', { name: 'Model' }).click();
    await breakdown.getByTestId('breakdown-model-claude-sonnet-4-6').click();
    await expect(page.getByTestId('usage-model-dialog')).toBeVisible();
    await page.waitForTimeout(600); // let the modal's open animation finish
    await shot(page, 'u-model');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('usage-model-dialog')).toHaveCount(0);

    await page.getByTestId('usage-machines').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('fleet-usage-panel')).toBeVisible({ timeout: 30_000 });
    await shot(page, 'u-machines');

    await page.getByTestId('usage-page').scrollIntoViewIfNeeded();
    await page.getByTestId('usage-machine-menu').click();
    await expect(page.getByRole('menu')).toBeVisible();
    await shot(page, 'u-machine');
    await page.getByRole('menuitem', { name: 'Model prices' }).click();
    await expect(page.getByTestId('usage-prices-dialog')).toBeVisible();
    await expect(page.getByTestId('price-row-future-model-x')).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(600); // let the modal's open animation finish
    await shot(page, 'u-prices');
    await page.getByRole('button', { name: 'Cancel' }).click();

    await page.getByTestId('usage-provider-menu').click();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.getByRole('menu').getByText('OpenAI').click();
    await expect(page.getByTestId('usage-provider-menu')).toHaveText(/2 of 3 providers/);
    await shot(page, 'u-provider');
    await page.getByRole('menu').getByText('OpenAI').click();
    await page.mouse.click(5, 300);

    await page.getByRole('tablist', { name: 'Period' }).getByRole('tab', { name: '7 days' }).click();
    await page.getByRole('tablist', { name: 'Metric' }).getByRole('tab', { name: 'Tokens' }).click();
    await expect(page.getByRole('img', { name: 'Daily processed tokens' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('tablist', { name: 'Metric' }).getByRole('tab', { name: 'Tokens' })).toHaveAttribute('aria-selected', 'true');
    await shot(page, 'u-tokens');
    await page.getByRole('tablist', { name: 'Period' }).getByRole('tab', { name: '30 days' }).click();

    await page.getByRole('tablist', { name: 'Metric' }).getByRole('tab', { name: 'Cost' }).click();
    await breakdown.getByRole('tab', { name: 'Issue' }).click();
    await breakdown.getByTestId('breakdown-issue-PAN-101').getByRole('button', { name: 'PAN-101' }).click();
    await expect(page).toHaveURL(/\/usage\?.*issue=PAN-101/);
    await context.close();
  });
});
