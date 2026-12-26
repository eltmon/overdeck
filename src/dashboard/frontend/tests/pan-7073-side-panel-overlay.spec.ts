/**
 * PAN-7073 — side panels that cover the page: a click on the dock's resize
 * handle keeps the saved width, a dock left open on a wide page does not
 * come back over a narrow one, opening any file closes an overlay dock, and
 * Escape closes the panel on top while moving the focus in and back out
 * (NFR-2, FR-1 to FR-7).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) with one throwaway git project,
 * `uat`, with `a.ts` and `b.ts` committed at its root — no workspace, so the
 * project's own path is the explorer root (`project:uat`).
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * Each test gets its own browser context (the default `page` fixture) and
 * never reloads: a reload sets `openSeq` to 0 and hides the WI-4 bug.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift the dock's host width.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const DECK = 'uat';
const DOCK_KEY = `overdeck.dock.${DECK}`;

let dashboard: IsolatedDashboard;
let repo: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function seedProject(home: string): void {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'pan-7073-uat-repo-')));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'uat');
  git(repo, 'config', 'user.email', 'uat@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  for (const name of ['a', 'b']) {
    writeFileSync(path.join(repo, `${name}.ts`), `export function ${name}(value: number): string {\n  return \`${name}: \${value}\`\n}\n`);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');

  writeFileSync(
    path.join(home, 'projects.yaml'),
    `projects:\n  ${DECK}:\n    name: ${DECK}\n    path: ${repo}\n    issue_prefix: UAT\n`,
  );
}

// Uncaught page errors fail every test here.
const pageErrors: string[] = [];
test.beforeEach(({ page }) => {
  pageErrors.length = 0;
  page.on('pageerror', (error) => pageErrors.push(error.message));
});
test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});

test.beforeAll(async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'overdeck-e2e-home-'));
  seedProject(home);
  dashboard = await startIsolatedDashboard({ home });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (repo) rmSync(repo, { recursive: true, force: true });
});

/** Opens the uat deck at `width`, seeded with the feed closed and the left column collapsed. */
async function openDeck(page: Page, width: number, extraStorage: Record<string, string> = {}): Promise<void> {
  await page.addInitScript(({ extra }) => {
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    for (const [key, value] of Object.entries(extra)) localStorage.setItem(key, value);
  }, { extra: extraStorage });
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${dashboard.baseUrl}/command-deck/${DECK}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Open new tab')).toBeVisible({ timeout: 30_000 });
}

const dock = (page: Page) => page.getByTestId('work-dock');
const treeItem = (page: Page, name: string) => page.getByRole('treeitem').filter({ hasText: name }).first();
const codeTabs = (page: Page) => page.getByRole('tab').filter({ hasText: /\.ts/ });

function savedDock(page: Page): Promise<{ open?: boolean; tab?: string; width?: number }> {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '{}'), DOCK_KEY);
}

function hasFocus(locator: ReturnType<Page['getByTestId']>): Promise<boolean> {
  return locator.evaluate((el) => el.contains(document.activeElement));
}

function isFocused(locator: ReturnType<Page['getByTestId']>): Promise<boolean> {
  return locator.evaluate((el) => el === document.activeElement);
}

/** Returns to the uat deck after leaving it: goBack(), or Open navigation + Project home if that fails. */
async function returnToDeck(page: Page): Promise<void> {
  await page.goBack();
  try {
    await expect(page.getByLabel('Open new tab')).toBeVisible({ timeout: 5000 });
  } catch {
    await page.getByTestId('topbar-open-navigation').click();
    await page.getByTestId('left-nav-project-home').click();
    await expect(page.getByLabel('Open new tab')).toBeVisible({ timeout: 10_000 });
  }
}

test('a click on the resize handle leaves the saved width; a drag saves it', async ({ page }) => {
  await openDeck(page, 760, { [DOCK_KEY]: JSON.stringify({ open: true, tab: 'files', width: 420 }) });
  await expect(dock(page)).toBeVisible();
  await expect.poll(() => dock(page).evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBe(360);

  const press = async (dx: number) => {
    const box = (await page.getByTestId('work-dock-resize').boundingBox())!;
    const midY = box.y + box.height / 2;
    const midX = box.x + box.width / 2;
    await page.mouse.move(midX, midY);
    await page.mouse.down();
    if (dx !== 0) await page.mouse.move(midX + dx, midY);
    await page.mouse.up();
  };

  await press(0);
  await expect.poll(async () => (await savedDock(page)).width).toBe(420);

  await press(40);
  await expect.poll(async () => (await savedDock(page)).width).toBe(320);
});

test('a dock left open inline stays closed when its page returns too narrow', async ({ page }) => {
  await openDeck(page, 1280);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+Shift+E');
  await expect(dock(page)).toBeVisible();

  await page.getByTestId('topbar-brand').click();
  await page.setViewportSize({ width: 600, height: 900 });
  await returnToDeck(page);

  await expect(dock(page)).toHaveCount(0);
  await expect.poll(async () => (await savedDock(page)).open).toBe(false);
});

test('asked from another page, the dock shows as an overlay', async ({ page }) => {
  await openDeck(page, 1280);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+Shift+E');
  await expect(dock(page)).toBeVisible();

  await page.getByTestId('topbar-brand').click();
  await page.setViewportSize({ width: 600, height: 900 });

  await page.getByTestId('topbar-open-navigation').click();
  await page.getByTestId('left-nav-files').click();
  await expect(dock(page)).toBeVisible();
  await expect.poll(() => dock(page).evaluate((el) => getComputedStyle(el).position)).toBe('absolute');
});

test('opening any file, including the active one again, closes the overlay dock', async ({ page }) => {
  await openDeck(page, 600);
  await page.locator('body').click({ position: { x: 5, y: 5 } });

  await page.keyboard.press('Control+Shift+E');
  await expect(dock(page)).toBeVisible();
  await treeItem(page, 'a.ts').click();
  await expect(dock(page)).toHaveCount(0);
  await expect(codeTabs(page)).toHaveCount(1);
  await expect(codeTabs(page).first()).toContainText('a.ts');

  await page.keyboard.press('Control+Shift+E');
  await expect(dock(page)).toBeVisible();
  await treeItem(page, 'b.ts').click();
  await expect(dock(page)).toHaveCount(0);
  await expect(codeTabs(page)).toHaveCount(1);
  await expect(codeTabs(page).first()).toContainText('b.ts');

  await page.keyboard.press('Control+Shift+E');
  await expect(dock(page)).toBeVisible();
  await treeItem(page, 'b.ts').click();
  await expect(dock(page)).toHaveCount(0);
});

test('the overlay dock takes the focus; Escape closes an open menu first, then the dock', async ({ page }) => {
  await openDeck(page, 600);
  const filesButton = page.locator('[data-testid="project-home"]')
    .getByRole('toolbar', { name: 'Project tools' })
    .getByRole('button', { name: 'Files' });
  await filesButton.click();
  await expect(dock(page)).toBeVisible();
  await expect.poll(() => hasFocus(dock(page))).toBe(true);

  await dock(page).getByRole('button', { name: 'View options' }).click();
  const menu = page.getByRole('menu', { name: 'View options' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(dock(page)).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dock(page)).toHaveCount(0);
  await expect.poll(() => isFocused(filesButton)).toBe(true);
});

test('the Activity feed drawer takes the focus; Escape closes it and returns the focus', async ({ page }) => {
  await openDeck(page, 800);
  const toggle = page.getByTestId('topbar-activity-feed');
  await toggle.click();
  const feed = page.getByTestId('right-column');
  await expect(feed).toBeVisible();
  await expect.poll(() => hasFocus(feed)).toBe(true);

  await page.keyboard.press('Escape');
  await expect(feed).toHaveCount(0);
  await expect.poll(() => isFocused(toggle)).toBe(true);
});

test('the left column drawer takes the focus; Escape closes its More menu first, then the drawer', async ({ page }) => {
  await openDeck(page, 800);
  const opener = page.getByTestId('topbar-open-navigation');
  await opener.click();
  const column = page.getByTestId('left-column');
  await expect.poll(() => hasFocus(column)).toBe(true);

  await page.getByTestId('left-nav-more').click();
  const menu = page.getByTestId('left-nav-more-menu');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(column).not.toHaveClass(/hidden/);

  await page.keyboard.press('Escape');
  await expect(column).toHaveClass(/hidden/);
  await expect.poll(() => isFocused(opener)).toBe(true);
});
