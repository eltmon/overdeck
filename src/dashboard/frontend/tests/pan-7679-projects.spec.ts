/**
 * PAN-7679: stars, last use, the search and which project is open, against a
 * real built dashboard with its own home (never the live one) and a fresh
 * browser context for each test. `npm run build` first: the fixture serves dist.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createConversation } from '../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);
// One server holds the stars, the last use and the open projects of every test here.
test.describe.configure({ mode: 'serial' });

/** The server has to scan before the first deck shows. */
const SOON = { timeout: 30_000 };
const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet'];

let root = '';
let dashboard: IsolatedDashboard | undefined;
let phoneConversation = 0;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  root = mkdtempSync(join(tmpdir(), 'pan-7679-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const projects = NAMES.map((name) => {
    const key = `${name.toLowerCase()}-key`;
    mkdirSync(join(root, key));
    return `  ${key}:\n    name: ${name}\n    path: ${join(root, key)}\n    issue_prefix: ${name.slice(0, 3).toUpperCase()}\n    github_repo: acme/${name.toLowerCase()}\n`;
  });
  writeFileSync(join(home, 'projects.yaml'), `projects:\n${projects.join('')}`);
  const saved = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
  try {
    phoneConversation = createConversation({
      name: 'pan-7679-phone', tmuxSession: 'conv-pan-7679-phone', cwd: join(root, 'juliet-key'), harness: 'claude-code', title: 'On the phone', workspaceId: null,
    }).id;
  } finally {
    closeOverdeckDatabase();
    if (saved === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = saved;
  }
  dashboard = await startIsolatedDashboard({ home, env: { HOME: join(root, 'user-home') } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
});

interface Personal { stars: string[]; lastUsed: Record<string, number>; open: string[] }

async function personal(): Promise<Personal> {
  const response = await fetch(`${dashboard!.baseUrl}/api/registered-projects/personal`);
  if (!response.ok) throw new Error(`personal answered ${response.status}`);
  return await response.json() as Personal;
}
const openNow = async () => (await personal()).open;

async function openDeck(page: Page, name: string): Promise<void> {
  await page.goto(`${dashboard!.baseUrl}/command-deck/${name}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('project-switcher')).toContainText(name, SOON);
}
/** A context that is torn down sends no last note; a tab that a person closes does. So each test closes its tabs, and the server must know. */
test.afterEach(async ({ context }) => {
  for (const page of context.pages()) await page.close();
  await expect.poll(openNow, { timeout: 10_000 }).toEqual([]);
});

const row = (page: Page, name: string) => page.getByTestId(`project-switcher-row-${name}`);
const star = (page: Page, name: string) => page.getByTestId(`project-star-${name.toLowerCase()}-key`);

test('a star shows in the other tab when it opens the switcher, and a closed tab is no longer open', async ({ context }) => {
  const [one, two] = [await context.newPage(), await context.newPage()];
  await openDeck(one, 'Alpha');
  await openDeck(two, 'Bravo');
  await expect.poll(openNow, SOON).toEqual(['alpha-key', 'bravo-key']);

  await one.getByTestId('project-switcher').click();
  await star(one, 'Hotel').click();
  await expect(star(one, 'Hotel')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await personal()).stars).toEqual(['hotel-key']);
  // The star did not pick the project, and the row is where it was.
  await expect(one).toHaveURL(/\/command-deck\/Alpha$/);
  await expect(one.getByRole('group', { name: 'Starred' })).toHaveCount(0);

  await two.getByTestId('project-switcher').click();
  await expect(star(two, 'Hotel')).toHaveAttribute('aria-pressed', 'true');
  await two.keyboard.press('Escape');
  await two.getByTestId('project-switcher').click();
  await expect(two.getByRole('group', { name: 'Starred' }).getByTestId('project-switcher-row-Hotel')).toBeVisible();

  await one.close();
  await expect.poll(openNow, { timeout: 10_000 }).toEqual(['bravo-key']);
});

test('a direct link opens a project, the first click makes it used, and a hidden page names nothing', async ({ page }) => {
  await openDeck(page, 'Charlie');
  await expect.poll(openNow, SOON).toEqual(['charlie-key']);
  expect((await personal()).lastUsed).not.toHaveProperty('charlie-key');

  await page.getByTestId('project-switcher').click();
  await expect.poll(async () => (await personal()).lastUsed['charlie-key'] ?? 0).toBeGreaterThan(Date.now() - 60_000);
  await page.keyboard.press('Escape');

  // "Visible" takes the override away: a page that closes must be able to read "hidden".
  const setVisibility = (state: 'hidden' | 'visible') => page.evaluate((value) => {
    if (value === 'hidden') Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    else delete (document as { visibilityState?: string }).visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await setVisibility('hidden');
  await expect.poll(openNow, { timeout: 10_000 }).toEqual([]);
  await setVisibility('visible');
  await expect.poll(openNow, { timeout: 10_000 }).toEqual(['charlie-key']);
});

test('the open project keeps its star and its last use when its name changes', async ({ page }) => {
  await openDeck(page, 'Delta');
  await page.getByTestId('project-switcher').click();
  await star(page, 'Delta').click();
  await expect.poll(async () => (await personal()).stars).toContain('delta-key');
  await page.getByTestId('project-switcher-rename').click();
  const field = page.getByRole('textbox', { name: 'Rename Delta' });
  await field.fill('Delta Two');
  await field.press('Enter');
  await expect(page.getByTestId('project-switcher')).toContainText('Delta Two', SOON);
  await page.getByTestId('project-switcher').click();
  await expect(page.getByRole('group', { name: 'Starred' }).getByTestId('project-switcher-row-Delta Two')).toBeVisible(SOON);
  await expect(star(page, 'Delta')).toHaveAttribute('aria-pressed', 'true');
  expect(await openNow()).toEqual(['delta-key']);
  expect((await personal()).lastUsed).toHaveProperty('delta-key');
});

test('500 projects: at most 100 rows, and the keyboard alone opens the project of a pasted link', async ({ page, context }, testInfo) => {
  const many = Array.from({ length: 500 }, (_, i) => ({
    key: `site-${i}`, name: `Site ${i}`, path: `/srv/site-${i}`, githubRepo: `owner${i % 20}/shop-${i}`, issuePrefixes: [`S${i}X`],
  }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: many }));
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: dashboard!.baseUrl });
  await openDeck(page, 'Site 1');
  await page.evaluate(() => navigator.clipboard.writeText('https://github.com/Owner17/shop-417/pull/3'));

  await page.getByTestId('project-switcher').focus();
  await page.keyboard.press('Enter');
  const search = page.getByTestId('project-switcher-filter');
  await expect(search).toBeFocused();
  const rows = page.locator('[data-testid^="project-switcher-row-Site "]');
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeLessThanOrEqual(100);
  await page.getByTestId('project-switcher-menu').screenshot({ path: testInfo.outputPath('switcher-500.png') });

  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('project-switcher-row-all-projects')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();

  await page.keyboard.press('ControlOrMeta+V');
  await expect(page.getByTestId('project-switcher-menu').getByRole('status')).toHaveText('1 found');
  await expect(row(page, 'Site 417')).toContainText('owner17/shop-417');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/command-deck\/Site(%20|\+)417$/);
  await expect(page.getByTestId('project-switcher-menu')).toHaveCount(0);
});

test.describe('390 px', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the switcher of the drawer stays inside the screen, and a finger can hit the star', async ({ page }, testInfo) => {
    await openDeckInDrawer(page);
    const menu = page.getByTestId('project-switcher-menu');
    await expect(star(page, 'Golf')).toBeVisible(SOON);
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(await menu.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const target = (await star(page, 'Golf').boundingBox())!;
    expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath('switcher-390.png') });
    await star(page, 'Golf').tap();
    await expect(star(page, 'Golf')).toHaveAttribute('aria-pressed', 'true');
    await expect(menu).toBeVisible();
  });

  test('the phone app names the project of the conversation it shows', async ({ page }) => {
    await page.goto(`${dashboard!.baseUrl}/m?conversation=${phoneConversation}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('On the phone').first()).toBeVisible(SOON);
    await expect.poll(openNow, SOON).toEqual(['juliet-key']);
  });
});

async function openDeckInDrawer(page: Page): Promise<void> {
  await page.goto(`${dashboard!.baseUrl}/command-deck/Echo`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Open navigation' }).click(SOON);
  await page.getByTestId('project-switcher').click();
}
