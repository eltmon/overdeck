// playwright-ci: exclude seeds git repositories and needs a full build, like pan-5289-work-dock.spec.ts
/**
 * The dock diff for a conversation in an unregistered local folder (PAN-6993,
 * WI-4): the folder is a plain git repository in no registered project, so
 * the explorer has no root for it, but the diff of its uncommitted file still
 * renders through GET /api/conversations/:name/changes/file.
 *
 * Runs against an **isolated** dashboard, seeded first with the shared
 * workflow fixture (`scripts/dev/seed-workflow-fixture.ts`, which registers
 * project `workflow-fixture` so the new conversation's `projectKey` lists it
 * in the fixture deck), then with `tests/fixtures/seed-unregistered-folder.ts`.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * Not in CI's `test:playwright` list (B-D14): it seeds git repositories.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const DECK = 'workflow-fixture';

test.setTimeout(180_000);
test.describe.configure({ mode: 'serial' });

let dashboard: IsolatedDashboard;
let tmp: string;

const dock = (page: Page): Locator => page.getByTestId('work-dock');

async function openDeck(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'false');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck.ui.awarenessCollapsed', 'true');
  });
  await page.goto(`${dashboard.baseUrl}/command-deck/${DECK}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Open new tab')).toBeVisible({ timeout: 30_000 });
}

async function openConversation(page: Page, title: string): Promise<void> {
  await page.getByText(title, { exact: true }).first().click();
  await expect(page.getByRole('tab', { name: new RegExp(title) }).first()).toBeVisible({ timeout: 30_000 });
}

const pageErrors: string[] = [];
test.beforeEach(({ page }) => {
  pageErrors.length = 0;
  page.on('pageerror', (error) => pageErrors.push(error.message));
});
test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});

test.beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'pan-6993-unregistered-'));
  const overdeckHome = path.join(tmp, 'overdeck');
  const fakeHome = path.join(tmp, 'home');
  mkdirSync(overdeckHome, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  const env = { ...process.env, OVERDECK_HOME: overdeckHome, HOME: fakeHome };
  await execFileAsync(
    'node',
    ['--import', 'tsx', 'scripts/dev/seed-workflow-fixture.ts', '--root', path.join(tmp, 'fixture'), '--home', fakeHome],
    { cwd: REPO_ROOT, env },
  );
  await execFileAsync(
    'node',
    ['--import', 'tsx', 'src/dashboard/frontend/tests/fixtures/seed-unregistered-folder.ts', '--root', path.join(tmp, 'unregistered'), '--home', fakeHome],
    { cwd: REPO_ROOT, env },
  );
  dashboard = await startIsolatedDashboard({ home: overdeckHome, env: { HOME: fakeHome } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('renders the diff of an uncommitted file in a folder that is not a registered project', async ({ page }) => {
  await openDeck(page);
  await openConversation(page, 'Unregistered folder conversation');
  await page.keyboard.press('Control+Shift+G');
  const notCommitted = dock(page).getByRole('group', { name: 'Not committed yet' });
  await expect(notCommitted).toBeVisible({ timeout: 30_000 });

  await notCommitted.locator('[data-change-path="notes.html"]').getByTitle('notes.html').click();
  const view = dock(page).getByTestId('dock-diff-view');
  await expect(view).toBeVisible();
  await expect(view.locator('[data-diff-file-path="notes.html"]')).toBeVisible({ timeout: 30_000 });
  await expect(view).toContainText('hello from the unregistered folder');
  await expect(view).not.toContainText("Open this conversation's folder on this machine");
});
