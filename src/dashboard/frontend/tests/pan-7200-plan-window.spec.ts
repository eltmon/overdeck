/**
 * PAN-7200: a plan opens in its own browser window at the same place, and the viewer follows the
 * dashboard between light and dark.
 *
 * Runs against an isolated dashboard (its own temp `OVERDECK_HOME` and a fake `HOME`, never the
 * operator's live dashboard on :3011). `npm run build` first: the fixture serves the built frontend.
 */
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openSeededHome } from './fixtures/project-home.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FILE = 'shared-plan.json';
const WINDOW_BUTTON = { name: 'Open in its own window' };

test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 920 } });

let dashboard: IsolatedDashboard;
let home: string;
let file: string;

test.beforeAll(async () => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), 'pan-7200-')));
  mkdirSync(path.join(home, 'Downloads'));
  // Named like any JSON file: only its content says it is a plan.
  file = path.join(home, 'Downloads', FILE);
  copyFileSync(path.join(REPO_ROOT, 'packages/xbrief/test/overdeck.xbrief.json'), file);
  dashboard = await startIsolatedDashboard({ env: { HOME: home } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (home) rmSync(home, { recursive: true, force: true });
});

const overlay = (page: Page) => page.getByRole('dialog', { name: `${FILE} xBRIEF viewer` });
const heading = (viewer: Locator) => viewer.getByRole('heading', { level: 1 });

async function openFile(page: Page): Promise<Locator> {
  await page.addInitScript(() => {
    if (!localStorage.getItem('overdeck.ui.theme')) localStorage.setItem('overdeck.ui.theme', 'light');
  });
  await page.goto(`${dashboard.baseUrl}/open?path=${encodeURIComponent(file)}`, { waitUntil: 'domcontentloaded' });
  await expect(heading(overlay(page))).toBeVisible({ timeout: 30_000 });
  return overlay(page);
}

/** Press the button in `viewer` and return the plan viewer of the window it opens. */
async function moveOut(page: Page, viewer: Locator, name: string): Promise<{ popup: Page; plan: Locator }> {
  const opened = page.waitForEvent('popup');
  await viewer.getByRole('button', WINDOW_BUTTON).click();
  const popup = await opened;
  const plan = popup.getByRole('region', { name });
  await expect(heading(plan)).toBeVisible({ timeout: 30_000 });
  await expect(plan.getByRole('button', { name: 'Close document' })).toHaveCount(0);
  await expect(plan.getByRole('button', WINDOW_BUTTON)).toHaveCount(0);
  return { popup, plan };
}

/** Answers the plan reads of PAN-101 in every page of the context: the new window is another page. */
async function answerPlan(context: BrowserContext): Promise<void> {
  const items = [
    { id: 'first', title: 'The first step', status: 'pending' },
    { id: 'second', title: 'The second step', status: 'pending' },
  ];
  const plan = {
    xBRIEFInfo: { version: '0.8', created: '2026-12-24T00:00:00Z' },
    plan: { id: 'pan-101', title: 'Plan of PAN-101', status: 'running', items, edges: [{ from: 'first', to: 'second', type: 'blocks' }] },
  };
  await context.route('**/api/workspaces/PAN-101/plan*', (route) =>
    route.fulfill({
      json: { source: JSON.stringify(plan), statuses: { first: 'completed', second: 'in_progress' }, criticalPath: ['second'] },
    }),
  );
}

async function openPlanTab(page: Page, theme: 'light' | 'dark' = 'light'): Promise<Locator> {
  await answerPlan(page.context());
  await openSeededHome(page, dashboard.baseUrl, { theme, needsYou: false });
  await page.goto(`${dashboard.baseUrl}/command-deck/overdeck/PAN-101?tab=plan`, { waitUntil: 'domcontentloaded' });
  const panel = page.getByTestId('drawer-tab-panel-plan');
  await expect(panel.getByRole('button', WINDOW_BUTTON)).toBeVisible({ timeout: 30_000 });
  return panel;
}

test('a plan file moves to its own window on the same item, also after a reload', async ({ page }) => {
  const viewer = await openFile(page);
  await viewer.locator('nav .item').nth(1).click();
  await expect(heading(viewer)).toHaveText('Verify offline');
  const { popup, plan } = await moveOut(page, viewer, `${FILE} xBRIEF viewer`);
  await expect(heading(plan)).toHaveText('Verify offline');
  await expect(overlay(page)).toHaveCount(0);
  await expect(popup).toHaveTitle(`${FILE} — Overdeck`);
  await popup.reload();
  await expect(heading(plan)).toHaveText('Verify offline', { timeout: 30_000 });
});

test('a plan file moves to its own window on the map at the same zoom', async ({ page }) => {
  const viewer = await openFile(page);
  await viewer.getByRole('button', { name: /^Dependency map/ }).click();
  await viewer.getByLabel('Zoom').selectOption('0.72');
  const { plan } = await moveOut(page, viewer, `${FILE} xBRIEF viewer`);
  await expect(heading(plan)).toHaveText('Dependency map');
  await expect(plan.getByLabel('Zoom')).toHaveValue('0.72');
  await expect(overlay(page)).toHaveCount(0);
});

test('the Plan tab opens the live plan at the map, read only', async ({ page }) => {
  const panel = await openPlanTab(page);
  await page.screenshot({ path: test.info().outputPath('plan-tab.png') });
  const { plan } = await moveOut(page, panel, 'PAN-101 plan');
  await expect(heading(plan)).toHaveText('Dependency map');
  await plan.locator('[data-node-id="second"]').click();
  await expect(heading(plan)).toHaveText('The second step');
  await expect(plan.locator('.state').first()).toHaveText('In progress');
  await expect(plan.getByRole('button', { name: /^(Edit|Add|Manage)/ })).toHaveCount(0);
});

/** The viewer's own colors in Blueprint, the palette of the npx page. In another theme they come from that theme's page. */
const BLUEPRINT = {
  light: { '--x-done': '#4d8b12', '--x-live': '#1d5fc4', '--x-broken': '#dc2626', '--x-head': '#102535', '--x-export': '#97edd3', '--x-on-export': '#102535' },
  dark: { '--x-done': '#8fcf4c', '--x-live': '#5b9dff', '--x-broken': '#ef4444', '--x-head': '#0a1620', '--x-export': '#97edd3', '--x-on-export': '#0a1620' },
};
const OTHER_THEMES = {
  '--x-done': 'var(--success)', '--x-live': 'var(--info)', '--x-broken': 'var(--destructive)',
  '--x-head': 'var(--card)', '--x-export': 'var(--x-fill)', '--x-on-export': 'var(--primary-foreground)',
};

for (const theme of ['blueprint', 'broadsheet', 'ledger'] as const) {
  test(`the viewer keeps its colors in ${theme}, in the Plan tab and in its own window`, async ({ browser }) => {
    writeFileSync(path.join(dashboard.home, 'config.yaml'), `ui:\n  theme: ${theme}\n`);
    await expect.poll(async () => ((await (await fetch(`${dashboard.baseUrl}/api/settings`)).json()) as { ui?: { theme?: string } }).ui?.theme).toBe(theme);
    for (const mode of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 920 } });
      try {
        const page = await context.newPage();
        const panel = await openPlanTab(page, mode);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const { popup, plan } = await moveOut(page, panel, 'PAN-101 plan');
        await expect(popup.locator('html')).toHaveAttribute('data-theme', theme);
        const expected = theme === 'blueprint' ? BLUEPRINT[mode] : OTHER_THEMES;
        for (const [place, viewer] of [['tab', panel], ['window', plan]] as const) {
          const wrong = await viewer.locator('#app').evaluate((app, wanted) => {
            const box = app.appendChild(document.createElement('i'));
            const color = (value: string) => { box.style.color = value; return getComputedStyle(box).color; };
            const problems = Object.entries(wanted).filter(([name, value]) => color(`var(${name})`) !== color(value)).map(([name]) => `${name} is ${color(`var(${name})`)}`);
            box.remove();
            return problems;
          }, expected);
          expect(wrong, `${place}, ${mode}`).toEqual([]);
          await expect(viewer.locator('#app')).toHaveCSS('color-scheme', mode);
          await viewer.page().screenshot({ path: test.info().outputPath(`${theme}-${mode}-${place}.png`) });
        }
      } finally {
        await context.close();
      }
    }
  });
}

test('an edited copy opens no window and keeps its edit', async ({ page }) => {
  const panel = await openPlanTab(page);
  await panel.getByRole('button', { name: 'Expand xBRIEF full screen' }).click();
  const copy = page.getByRole('dialog', { name: 'PAN-101 xBRIEF editor' });
  await copy.locator('nav .item').first().click({ timeout: 30_000 });
  await copy.getByRole('button', { name: 'Edit item' }).click();
  await copy.getByLabel('Title', { exact: true }).first().fill('Edited here');
  await copy.getByRole('button', { name: 'Apply changes' }).click();
  await copy.getByRole('button', WINDOW_BUTTON).click();
  await expect(page.getByText('Export your edited copy, or choose Review edits and Reset draft')).toBeVisible();
  await expect(heading(copy)).toHaveText('Edited here');
  expect(page.context().pages()).toHaveLength(1);
});

test('the open viewer follows the theme button without a reload', async ({ page }) => {
  const viewer = await openFile(page);
  const app = viewer.locator('#app');
  const pageBackground = () =>
    page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.background = 'var(--background)';
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
  const light = await pageBackground();
  await expect(app).toHaveCSS('background-color', light);
  await page.evaluate(() => document.body.setAttribute('data-same-page', ''));
  // The viewer covers the top bar, so the click goes to the button itself.
  await page.getByTestId('topbar-theme').dispatchEvent('click');
  await expect.poll(pageBackground).not.toBe(light);
  await expect(app).toHaveCSS('background-color', await pageBackground());
  await expect(app).toHaveCSS('color-scheme', 'dark');
  await page.getByTestId('topbar-theme').dispatchEvent('click');
  await expect(app).toHaveCSS('background-color', light);
  await expect(page.locator('body[data-same-page]')).toHaveCount(1);
});

test('an address that names no plan says so', async ({ page }) => {
  await page.goto(`${dashboard.baseUrl}/popout/pane?plan=%7B%7D`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('This plan link is not valid.')).toBeVisible({ timeout: 30_000 });
});
