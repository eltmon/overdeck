/**
 * PAN-6887: Start an issue in a real browser — its three entry points, the
 * keyboard-only search, an uncertain create, and connecting a project that has
 * no tracker. Saves the four PR screenshots.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) and in its own browser contexts.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * The tracker routes are stubbed with `page.route`, so no test can reach a real
 * tracker. The last test leaves them unstubbed for a project the isolated
 * server does not know: it proves the route, its guard and the page's session.
 *
 * Seeding follows tests/pan-6522-feedback.spec.ts: an `addInitScript` snapshot
 * in `pan-snapshot-cache-v1` fills the store, and `/ws/rpc` is closed.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type Browser, type Page } from '@playwright/test';
import type { DashboardSnapshot, ProjectIssueTrackerView } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';

const SCREENSHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-6887');
const NOW = '2026-12-20T12:00:00.000Z';
const PROJECT = { key: 'demo', name: 'Demo', path: '/srv/demo', linearTeam: 'DEMO', issuePrefixes: ['DEMO'] };
const READY: ProjectIssueTrackerView = { status: 'ready', tracker: 'github', issuesUrl: 'https://github.com/acme/demo/issues' };

test.setTimeout(120_000);

const ISSUES = [
  { id: 'DEMO-1', title: 'Fix the login redirect loop', createdAt: '2026-12-10T00:00:00.000Z', state: 'backlog' },
  { id: 'DEMO-2', title: 'Add a dark theme to the login page', createdAt: '2026-12-09T00:00:00.000Z', state: 'planned' },
  { id: 'DEMO-3', title: 'Export reports as CSV', createdAt: '2026-12-12T00:00:00.000Z', state: 'backlog' },
  { id: 'DEMO-4', title: 'Login page is slow on large projects', createdAt: '2026-12-11T00:00:00.000Z', state: 'working' },
  { id: 'DEMO-5', title: 'Show the last login date', createdAt: '2026-12-08T00:00:00.000Z', state: 'in-review' },
];

const SNAPSHOT = {
  sequence: 1,
  timestamp: NOW,
  specialists: [],
  backendPanes: [],
  agents: [],
  derivedIssueStates: ISSUES.map(({ id, state }) => ({ issueId: id, state })),
  issues: ISSUES.map(({ id, title, createdAt }) => ({
    id, identifier: id, title, createdAt, updatedAt: createdAt, status: 'Todo', state: 'todo', priority: 3, labels: [],
    url: `https://github.com/acme/demo/issues/${id.split('-')[1]}`, source: 'github',
  })),
} as unknown as DashboardSnapshot;

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  mkdirSync(SCREENSHOTS, { recursive: true });
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

/** Open the demo project's Home. `tracker: null` leaves the tracker routes to the isolated server. */
async function openHome(browser: Browser, tracker: ProjectIssueTrackerView | null = READY) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  await page.addInitScript((entry) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', 'dark');
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'false');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, { data: SNAPSHOT, timestamp: NOW });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [PROJECT] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  if (tracker) {
    await page.route('**/api/projects/demo/issue-tracker', (route) => route.fulfill({ json: route.request().method() === 'POST' ? READY : tracker }));
  }
  await page.goto(`${dashboard.baseUrl}/command-deck/Demo`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('project-home')).toBeVisible({ timeout: 30_000 });
  return { context, page };
}

const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Start an issue' });
const fieldOf = (page: Page) => dialogOf(page).getByRole('combobox', { name: 'Issue', exact: true });

async function openFromHome(page: Page) {
  await page.getByTestId('project-home').getByRole('button', { name: 'Start an issue…' }).click();
  await expect(fieldOf(page)).toBeFocused();
}

/** Save one PR screenshot, after the dialog's fade-in. */
const shoot = (page: Page, name: string) => page.screenshot({ path: path.join(SCREENSHOTS, name), animations: 'disabled' });

/** Escape from the field closes the dialog. */
async function closeWithEscape(page: Page) {
  await page.keyboard.press('Escape');
  await expect(dialogOf(page)).toHaveCount(0);
}

test.describe('PAN-6887 Start an issue', () => {
  test('opens from Home, the left column and the palette', async ({ browser }) => {
    const { context, page } = await openHome(browser);
    await openFromHome(page);
    await closeWithEscape(page);

    await page.getByTestId('left-list-tab-issues').click();
    await page.getByTestId('left-issues-new').click();
    await expect(fieldOf(page)).toBeFocused();
    await expect(dialogOf(page).getByRole('combobox', { name: 'Project' })).toHaveCount(0);
    await closeWithEscape(page);

    await page.keyboard.press('ControlOrMeta+K');
    // The palette is loaded on first use, so wait for its field before typing.
    await page.getByPlaceholder('Search commands, issues, conversations, memory…').fill('new issue');
    await page.getByRole('option', { name: /New issue…/ }).click();
    await expect(dialogOf(page).getByRole('combobox', { name: 'Project' })).toHaveValue('demo');
    await expect(fieldOf(page)).toBeVisible();
    await closeContextQuietly(context);
  });

  test('keyboard only: search, choose and go back', async ({ browser }) => {
    const { context, page } = await openHome(browser);
    await openFromHome(page);
    await page.keyboard.type('login');
    const rows = dialogOf(page).getByRole('option');
    await expect(rows).toHaveText([/DEMO-4.*in progress/, /DEMO-1.*not planned/, /DEMO-2.*Planned, not started/, /DEMO-5.*in review/, 'Create "login"']);
    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
    await shoot(page, 'search.png');

    await page.keyboard.press('Enter');
    await expect(fieldOf(page)).toHaveValue('DEMO-1');
    await expect(dialogOf(page).getByRole('button', { name: 'Plan and start DEMO-1…' })).toBeEnabled();
    await closeWithEscape(page);
    await closeContextQuietly(context);
  });

  test('a create the tracker did not confirm keeps the text and is sent once', async ({ browser }) => {
    const { context, page } = await openHome(browser);
    const posts: unknown[] = [];
    await page.route('**/api/projects/demo/issues', async (route) => {
      posts.push(route.request().postDataJSON());
      await route.fulfill({ status: 504, json: { error: 'create-uncertain', message: 'timed out' } });
    });
    await openFromHome(page);
    await page.keyboard.type('Login fails after a password reset');
    await page.keyboard.press('Enter');
    const title = dialogOf(page).getByRole('textbox', { name: 'Title' });
    await expect(title).toBeFocused();
    await dialogOf(page).getByRole('textbox', { name: 'Description (optional)' }).fill('Reset the password, then log in. The page reloads for ever.');
    await shoot(page, 'create.png');

    await title.press('Enter');
    await expect(dialogOf(page).getByRole('alert')).toContainText('GitHub did not confirm this. The issue may exist.');
    await expect(title).toHaveValue('Login fails after a password reset');
    await shoot(page, 'uncertain.png');

    // A form with one text field submits on Enter even without a submit button.
    await title.press('Enter');
    await title.press('Escape');
    await expect(fieldOf(page)).toHaveValue('Login fails after a password reset');
    expect(posts).toEqual([{ title: 'Login fails after a password reset', description: 'Reset the password, then log in. The page reloads for ever.' }]);
    await closeContextQuietly(context);
  });

  test('connects a project that has no tracker, then offers to create', async ({ browser }) => {
    const { context, page } = await openHome(browser, { status: 'suggest-github', githubRepo: 'acme/demo' });
    await openFromHome(page);
    const connect = dialogOf(page).getByRole('button', { name: 'Use GitHub Issues in acme/demo' });
    await expect(connect).toBeVisible();
    await expect(dialogOf(page).getByRole('option', { name: 'Create new issue' })).toHaveCount(0);
    await shoot(page, 'no-tracker.png');

    await connect.click();
    await expect(dialogOf(page).getByRole('option', { name: 'Create new issue' })).toBeVisible();
    await expect(connect).toHaveCount(0);
    await closeContextQuietly(context);
  });

  test('the real routes accept the page session and refuse a project they do not know', async ({ browser }) => {
    const { context, page } = await openHome(browser, null);
    const answered = page.waitForResponse((response) => response.url().endsWith('/api/projects/demo/issues'));
    await openFromHome(page);
    await page.keyboard.type('Never created');
    await page.keyboard.press('Enter');
    await dialogOf(page).getByRole('button', { name: 'Create', exact: true }).click();
    const response = await answered;
    expect({ status: response.status(), body: await response.json() }).toEqual({ status: 404, body: { error: 'unknown-project' } });
    await expect(dialogOf(page).getByRole('alert')).toHaveText('This project is no longer registered in Overdeck.');
    await closeContextQuietly(context);
  });
});
