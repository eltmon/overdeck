// playwright-ci: exclude seeds git repositories and needs the full build; see this file's header
/**
 * xBRIEF files open in the plan viewer (PAN-7058, PAN-6949): from a chat link,
 * the file explorer and `POST /api/ui/open`, for a plan in a project and one
 * outside every project, at desktop and phone widths in both color modes.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME` and a
 * fake `HOME`, never the operator's live dashboard on :3011) on the shared
 * workflow fixture, plus two plan files and a chat message that links them.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * Screenshots go to `XBRIEF_SCREENSHOTS`, or to the test's output folder.
 */
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const DECK = 'workflow-fixture';
const PLAN = 'browser plan.xbrief.json';
const REAL_PLAN = '.pan/specs/2026-12-05-PAN-6039-browser-p3-browser-chrome-tabs-omnibox-history-navigation-find-zoom-viewport-menus-downloads-pip.xbrief.json';

test.setTimeout(180_000);
test.use({ viewport: { width: 1600, height: 950 } });

let dashboard: IsolatedDashboard;
let tmp: string;
let outside: string;
let repo: string;

test.beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'pan-7058-')));
  const overdeckHome = path.join(tmp, 'overdeck');
  const home = path.join(tmp, 'home');
  mkdirSync(overdeckHome);
  mkdirSync(path.join(home, 'Downloads'), { recursive: true });
  await execFileAsync(
    'node',
    ['--import', 'tsx', 'scripts/dev/seed-workflow-fixture.ts', '--root', path.join(tmp, 'fixture'), '--home', home],
    { cwd: REPO_ROOT, env: { ...process.env, OVERDECK_HOME: overdeckHome, HOME: home } },
  );

  const transcripts = readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.jsonl'));
  const [transcript] = transcripts.map((file) => path.join(home, file)).filter((file) => readFileSync(file, 'utf8').includes('Added the app entry'));
  const last = JSON.parse(readFileSync(transcript!, 'utf8').trim().split('\n').at(-1)!);
  repo = last.cwd;
  copyFileSync(path.join(REPO_ROOT, REAL_PLAN), path.join(repo, 'docs', PLAN));
  writeFileSync(path.join(repo, 'docs', 'broken.xbrief.json'), '{"xBRIEFInfo":{"version":"0.8"},"plan":{}}\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=uat', '-c', 'user.email=uat@example.com', 'commit', '-qm', 'docs: add plans'], { cwd: repo });
  // Named like any JSON file: only its content says it is a plan.
  outside = path.join(home, 'Downloads', 'shared-plan.json');
  copyFileSync(path.join(REPO_ROOT, 'docs/design/mockups/xbrief/source/all.xbrief.json'), outside);

  const uuid = '00000000-0000-4000-8000-000000007058';
  appendFileSync(transcript!, JSON.stringify({
    ...last, uuid, parentUuid: last.uuid,
    message: { ...last.message, id: 'msg_plans', content: [{ type: 'text', text: `Plans: ${path.join(repo, 'docs', 'broken.xbrief.json')} and ${outside}` }] },
  }) + '\n');
  dashboard = await startIsolatedDashboard({ home: overdeckHome, env: { HOME: home } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const requests: string[] = [];
test.beforeEach(({ page }) => {
  requests.length = 0;
  page.on('request', (request) => requests.push(request.url()));
});

async function open(page: Page, url = `/command-deck/${DECK}`, theme: 'light' | 'dark' = 'light'): Promise<void> {
  await page.addInitScript((mode) => {
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck.ui.theme', mode);
  }, theme);
  await page.goto(dashboard.baseUrl + url, { waitUntil: 'domcontentloaded' });
}
const pane = (page: Page) => page.getByRole('region', { name: `${PLAN} xBRIEF viewer` });
const overlay = (page: Page) => page.getByRole('dialog', { name: 'shared-plan.json xBRIEF viewer' });
const openLink = (file: string) => `/open?path=${encodeURIComponent(file)}`;
async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const dir = process.env['XBRIEF_SCREENSHOTS'];
  await page.screenshot({ path: dir ? path.join(dir, `${name}.png`) : test.info().outputPath(`${name}.png`) });
}

for (const theme of ['light', 'dark'] as const) {
  test(`a project plan opens as a plan in its pane, ${theme}`, async ({ page }) => {
    await open(page, openLink(path.join(repo, 'docs', PLAN)), theme);
    await expect(pane(page).getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
    await pane(page).locator('.item').filter({ hasText: 'find-bar' }).first().click();
    await expect(pane(page).locator('.criterion')).toHaveCount(4);
    await shoot(page, `pane-${theme}`);
    // The pane is narrower than the window, so the layout must follow the pane.
    expect(await pane(page).locator('#app').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    await page.getByRole('tab', { name: 'JSON', exact: true }).click();
    await expect(page.locator('.monaco-editor').first()).toBeVisible({ timeout: 30_000 });
  });
}

test('typing in the viewer never reaches the dashboard, and its shortcut stays in the pane', async ({ page }) => {
  await open(page, openLink(path.join(repo, 'docs', PLAN)));
  await expect(pane(page).getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
  await pane(page).getByRole('heading', { level: 1 }).click();
  await page.keyboard.press('/');
  const search = pane(page).getByRole('searchbox', { name: 'Search work items' });
  await expect(search).toBeFocused();
  await page.keyboard.type('find-bar.ac1?gg');
  await expect(search).toHaveValue('find-bar.ac1?gg');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('saving a plan of the main checkout writes an edit workspace, not the checkout', async ({ page }) => {
  const file = path.join(repo, 'docs', PLAN);
  const before = readFileSync(file, 'utf8');
  await open(page, openLink(file));
  await pane(page).locator('.item').filter({ hasText: 'find-bar' }).first().click();
  await pane(page).getByRole('button', { name: 'Edit criterion 2' }).click();
  await pane(page).getByLabel('Title', { exact: true }).first().fill('Edited in the dashboard');
  await pane(page).getByRole('button', { name: 'Apply changes' }).click();
  await pane(page).getByRole('button', { name: 'Review & save' }).click();
  await shoot(page, 'review');
  await pane(page).getByRole('button', { name: 'Save to file' }).click();
  // The plan is not on origin, so the new edit workspace starts without it. Look for every copy.
  const saved = () =>
    readdirSync(tmp, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith(PLAN))
      .filter((name) => readFileSync(path.join(tmp, name), 'utf8').includes('Edited in the dashboard')).length;
  await expect.poll(saved, { timeout: 30_000 }).toBe(1);
  expect(readFileSync(file, 'utf8')).toBe(before);
  await expect(pane(page).getByRole('button', { name: 'Review & save' })).toHaveCount(0);
});

test('chat links open an invalid plan as JSON with the reason, and an outside plan over the window', async ({ page }) => {
  await open(page);
  await page.getByText('Fixture conversation', { exact: true }).first().click({ timeout: 30_000 });
  await page.getByRole('link', { name: /broken\.xbrief\.json/ }).click({ timeout: 30_000 });
  await expect(page.getByText(/isn’t a valid xBRIEF plan: plan\.title is required/)).toBeVisible({ timeout: 30_000 });
  await shoot(page, 'invalid');
  if (await page.getByRole('dialog', { name: /broken/ }).count()) await page.keyboard.press('Escape');

  if (!(await page.getByRole('link', { name: /shared-plan\.json/ }).isVisible())) await page.getByRole('tab', { name: /Fixture conversation/ }).first().click();
  await page.getByRole('link', { name: /shared-plan\.json/ }).click();
  await expect(overlay(page).getByText('Read only, outside of your projects · shared-plan.json')).toBeVisible({ timeout: 30_000 });
  await expect(overlay(page).getByRole('button', { name: /^Edit/ })).toHaveCount(0);
  await shoot(page, 'chat-outside');
  await overlay(page).getByRole('button', { name: 'Close document' }).click();
  await expect(overlay(page)).toHaveCount(0);
  const menuLink = page.getByRole('link', { name: /shared-plan\.json/ });
  await menuLink.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /^Open in (?!plan viewer)/ })).toBeVisible();
});

test('POST /api/ui/open shows an outside plan in the listening tab', async ({ page }) => {
  await open(page);
  await expect(page.getByLabel('Open new tab')).toBeVisible({ timeout: 30_000 });
  await page.bringToFront();
  const token = readFileSync(path.join(dashboard.home, 'internal-token'), 'utf8').trim();
  const post = (body: object) =>
    fetch(`${dashboard.baseUrl}/api/ui/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': token },
      body: JSON.stringify(body),
    });
  const response = await post({ path: outside, xbrief: true });
  expect(await response.json()).toMatchObject({ xbrief: true, path: outside });
  await expect(overlay(page).getByRole('heading', { name: 'Offline reading' }).or(overlay(page).locator('h1'))).toBeVisible({ timeout: 30_000 });
});

for (const theme of ['light', 'dark'] as const) {
  test(`an outside plan fits a phone, ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, openLink(outside), theme);
    await expect(overlay(page).locator('h1')).toBeVisible({ timeout: 30_000 });
    // Opaque, so the dashboard never shows through, and in the dashboard's theme (PAN-7198).
    const background = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.background = 'var(--background)';
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    expect(background).toMatch(/^rgb\(/);
    await expect(overlay(page).locator('#app')).toHaveCSS('background-color', background);
    expect(await overlay(page).locator('#app').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await shoot(page, `phone-${theme}`);
    await overlay(page).getByRole('button', { name: 'Show outline' }).click();
    await shoot(page, `phone-outline-${theme}`);
    await overlay(page).locator('.item').nth(1).click();
    await expect(overlay(page).locator('h1')).toHaveText('Verify offline');
    const origin = new URL(dashboard.baseUrl).host;
    expect(requests.filter((url) => /^https?:/.test(url) && new URL(url).host !== origin)).toEqual([]);
  });
}
