/**
 * Home one-sheet layout fits a 390 px phone in both modes (PAN-6033 NFR-2).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011), as pan-4523-river-bands.spec.ts
 * does. `npm run build` first: the fixture serves the built frontend from
 * `dist`.
 *
 * Seeding: EventRouter's instant-render path reads `pan-snapshot-cache-v1`
 * on mount, so an `addInitScript`-seeded busy-day snapshot populates the
 * store at once; `/ws/rpc` is closed so a real, empty bootstrap never
 * replaces it.
 *
 * Set PAN_6033_SCREENSHOTS=<dir> to also save a full-page screenshot of each
 * mode (used for visual review; nothing is written by default).
 */

import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

const SCREENSHOT_DIR = process.env.PAN_6033_SCREENSHOTS;
const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const PR = (n: number) => ({ url: `https://github.com/eltmon/overdeck/pull/${n}`, number: n, reviewState: 'approved', checks: 'green', mergeable: true });

function issue(identifier: string, title: string, state: string) {
  return { id: identifier, identifier, title, status: 'In Progress', priority: 2, labels: [], url: '', state, createdAt: ago(60 * 48) };
}

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    issues: [
      issue('PAN-9131', 'Release notes for v0.94: group the fourteen fixes by area or list them by date', 'in_progress'),
      issue('PAN-9112', 'Pending secret requests survive a dashboard restart without losing the operator answer', 'in_progress'),
      issue('PAN-5754', 'Design: isolate agents from the operator credential', 'in_review'),
      issue('PAN-9001', 'Docs: move the public API docs into their own repo', 'done'),
      issue('PAN-6024', 'Archive from the CLI fails with "Missing origin"', 'in_progress'),
    ],
    agents: [
      {
        id: 'agent-pan-9131', issueId: 'PAN-9131', role: 'work', status: 'running', runtime: 'claude-code', model: 'fable-5',
        startedAt: ago(30), lastActivity: ago(8),
        pendingInputCount: 1,
        pendingInputKinds: ['askUserQuestion'],
        pendingAskUserQuestion: { toolUseId: 'tu-9131', askedAt: ago(8), questions: [{ question: 'Group the 14 fixes by area (Dashboard, CLI, Pipeline), or list them by date?', options: [] }] },
      },
      { id: 'agent-pan-9112', issueId: 'PAN-9112', role: 'work', status: 'running', runtime: 'claude-code', model: 'fable-5', startedAt: ago(124), lastActivity: ago(1) },
      { id: 'agent-pan-9001', issueId: 'PAN-9001', role: 'work', status: 'stopped', lastActivity: ago(60 * 20) },
      { id: 'agent-pan-6024', issueId: 'PAN-6024', role: 'work', status: 'stopped', paused: true, pausedReason: 'operator hold', pausedAt: ago(60 * 24), runtime: 'claude-code', model: 'sonnet-5.5' },
    ],
    backendPanes: [
      { id: 'pane-9112', issue: 'PAN-9112', role: 'work', harness: 'claude-code', model: 'fable-5', state: 'working' },
      { id: 'pane-9131', issue: 'PAN-9131', role: 'work', harness: 'claude-code', model: 'fable-5', state: 'working' },
    ],
    derivedIssueStates: [
      { issueId: 'PAN-9131', state: 'working' },
      { issueId: 'PAN-9112', state: 'working' },
      { issueId: 'PAN-5754', state: 'ready', pr: PR(9011) },
      { issueId: 'PAN-9001', state: 'merged', pr: PR(9028) },
      { issueId: 'PAN-6024', state: 'working' },
    ],
    memory: {
      healthByIssueId: {
        'PAN-9112': { projectId: 'overdeck', issueId: 'PAN-9112', status: 'failing', reason: 'extract', detail: 'HTTP 401 unauthorized: the subscription token expired', updatedAt: ago(5) },
      },
    },
  } as unknown as DashboardSnapshot;
}

const PREREQUISITES = {
  platform: 'linux',
  allRequiredFound: true,
  checks: [
    { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
    { id: 'tmux', name: 'tmux', required: false, purpose: 'p', found: true, version: '3.3', install: { linux: '', mac: '', win: '' } },
    { id: 'docker', name: 'Docker', required: false, purpose: 'p', found: true, version: '27', install: { linux: '', mac: '', win: '' } },
  ],
  auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null },
  memory: { availableGb: 31.2, warnGb: 4, low: false },
};

async function installFixtures(page: Page, mode: 'simple' | 'advanced', theme: 'light' | 'dark'): Promise<void> {
  const cacheEntry = { data: buildSnapshot(), timestamp: new Date(NOW).toISOString() };
  await page.addInitScript(({ entry, uiMode, uiTheme }) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', uiMode);
    localStorage.setItem('overdeck.ui.theme', uiTheme);
  }, { entry: cacheEntry, uiMode: mode, uiTheme: theme });

  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: PREREQUISITES }));
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 10.77 } } }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({
    json: [
      { key: 'overdeck', name: 'overdeck', path: '/home/user/Projects/overdeck' },
      { key: 'mind-your-now', name: 'mind-your-now', path: '/home/user/Projects/mind-your-now' },
    ],
  }));
  await page.route('**/api/registry/features', (route) => route.fulfill({ json: { entries: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function openHome(page: Page, mode: 'simple' | 'advanced', theme: 'light' | 'dark' = 'light'): Promise<void> {
  await installFixtures(page, mode, theme);
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('home-setup-strip')).toBeVisible({ timeout: 10_000 });
}

async function scrollWidth(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth);
}

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), fullPage: true });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6033 Home sheet at 390 px', () => {
  test('Simple mode has no horizontal scroll', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await openHome(page, 'simple');
    await expect(page.locator('#home-needs')).toBeVisible();
    expect(await scrollWidth(page)).toBeLessThanOrEqual(390);
    await screenshot(page, 'simple-390-light');
    await context.close();
  });

  test('Advanced mode has no horizontal scroll and shows the alert and the projects', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await openHome(page, 'advanced');
    await expect(page.getByTestId('home-memory-failure')).toBeVisible();
    await expect(page.getByTestId('home-projects')).toBeVisible();
    expect(await scrollWidth(page)).toBeLessThanOrEqual(390);
    await screenshot(page, 'advanced-390-light');
    await context.close();
  });
});
