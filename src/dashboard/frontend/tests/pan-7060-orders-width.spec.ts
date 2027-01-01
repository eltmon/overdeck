/**
 * PAN-7060 WI-4: Order books fits the page at every width (FR-1, FR-2), every row shows at least
 * 150 px of title (FR-3), the hover actions never cover the status tag or the ID (FR-4), and the
 * open "More actions" menu stays inside the window (FR-5).
 *
 * Runs against an isolated dashboard with `/ws/rpc` closed, as in
 * tests/pan-5283-flywheel-board.spec.ts. `npm run build` first: the fixture serves the built
 * frontend from `dist`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { SWEEP_VIEWPORT, pageProblems, sweepPage } from './fixtures/page-sweep.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint; this forces a new
// worker, so it must be file-level, not inside a describe.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLYWHEEL_STATUS = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8'));

const PROJECT_KEY = 'overdeck';
const NOW = '2026-12-23T12:00:00.000Z';
const ACTIVE_BOOK_NAME = 'December intake and phone follow-ups';
/** PAN-203's unmet prerequisites: five, so its status "fills its cap" (D-5's 210 px/45% ceiling). */
const UNMET_PREREQS = ['PAN-210', 'PAN-211', 'PAN-212', 'PAN-213', 'PAN-214'];

function orderItem(issue: string, order: number, overrides: Record<string, unknown> = {}) {
  return { issue, lane: 'A', order, prereqs: [], reVerify: false, addedAt: NOW, addedBy: 'operator', ...overrides };
}

function activeBook() {
  const items = [
    orderItem('PAN-201', 1),
    orderItem('PAN-202', 2),
    orderItem('PAN-203', 3, { prereqs: UNMET_PREREQS }),
    orderItem('PAN-204', 4),
    orderItem('PAN-205', 5),
    orderItem('PAN-206', 6),
  ];
  return {
    id: 'book-active', name: ACTIVE_BOOK_NAME, status: 'ready', phase: 'active', queuePosition: 1, finished: false,
    settings: { laneAConcurrency: 1, posture: 'open' }, items, createdAt: NOW, updatedAt: NOW,
    progress: { total: items.length, landed: 0, drained: false, items: items.map((item) => ({ issue: item.issue, closed: false, parked: false, terminal: false })) },
  };
}

function simpleBook(id: string, name: string, phase: 'queued' | 'draft' | 'archived', queuePosition: number | null) {
  return {
    id, name, status: phase === 'archived' ? 'complete' : 'ready', phase, queuePosition, finished: false,
    settings: { laneAConcurrency: 2, posture: 'open' }, items: [], createdAt: NOW, updatedAt: NOW,
    progress: { total: 0, landed: 0, drained: false, items: [] },
  };
}

const BOOKS = [
  activeBook(),
  simpleBook('book-queued', 'Queued follow-up', 'queued', 2),
  simpleBook('book-draft', 'Draft migration', 'draft', null),
  simpleBook('book-archived', 'Archived cleanup', 'archived', null),
];

/** Each at least 90 characters, so the row needs real room to show 150 px of it. */
const TITLES: Record<string, string> = {
  'PAN-201': 'Give every webhook consumer its own retry queue so one slow downstream service cannot stall the rest of the fleet',
  'PAN-202': 'Replace the nightly full-table export with an incremental cursor so the warehouse sync finishes before the morning standup',
  'PAN-203': 'Move the phone client off the legacy polling endpoint and onto the websocket feed the dashboard already streams',
  'PAN-204': 'Teach the merge queue to re-run only the jobs that touched files in the failing shard instead of the whole suite',
  'PAN-205': 'Let the backlog sequencer reserve a rank range for a pinned issue so an insert never reshuffles work already in flight',
  'PAN-206': 'Record every gate admission decision in the pipeline journal so a stalled queue can be diagnosed after the fact',
};

/** Built like snapshot() in tests/fixtures/project-home.ts: the store, not the orders API, supplies row titles. */
function snapshotCacheEntry() {
  const issues = Object.entries(TITLES).map(([id, title]) => ({
    id, identifier: id, title, createdAt: NOW, updatedAt: NOW, status: 'Todo', state: 'todo',
    priority: 3, labels: [], url: `https://github.test/issues/${id.split('-')[1]}`, source: 'github',
  }));
  const data = {
    sequence: 1,
    timestamp: NOW,
    specialists: [],
    backendPanes: [],
    issues,
    // PAN-201 is "working", so PAN-202 (the next lane-A issue, concurrency 1) waits for a free slot.
    derivedIssueStates: [{ issueId: 'PAN-201', state: 'working' }],
    agents: [],
  };
  return { data, timestamp: NOW, issuesStripped: false };
}

async function routeOrders(page: Page): Promise<void> {
  // Registered first: Playwright checks the most-recently-registered matching route first, so the
  // specific routes below take priority and this is only the net for anything else the shell reads.
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: PROJECT_KEY, name: PROJECT_KEY, path: '/home/dev/Projects/overdeck' }] }));
  await page.route('**/api/orders', (route) => route.fulfill({ json: { books: BOOKS, project: PROJECT_KEY } }));
  await page.route('**/api/orders?*', (route) => route.fulfill({ json: { books: BOOKS, project: PROJECT_KEY } }));
  await page.route('**/api/orders/backlog-candidates*', (route) => route.fulfill({ json: { candidates: [] } }));
  await page.route('**/api/backlog/sequence*', (route) => route.fulfill({ json: { nodes: [], edges: [], zones: [] } }));
  await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: FLYWHEEL_STATUS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function openOrders(page: Page, baseUrl: string): Promise<void> {
  await page.addInitScript((cache) => localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache)), snapshotCacheEntry());
  await routeOrders(page);
  await page.goto(`${baseUrl}/backlog/orders?project=${PROJECT_KEY}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: ACTIVE_BOOK_NAME })).toBeVisible({ timeout: 30_000 });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test.describe('sweeps clean', () => {
  test.use({ viewport: SWEEP_VIEWPORT });

  test('with Add issues closed, and again with it open', async ({ page }) => {
    await openOrders(page, dashboard.baseUrl);
    expect(await sweepPage(page)).toEqual([]);
    await page.getByRole('button', { name: '+ Add issues' }).click();
    await expect(page.getByRole('complementary', { name: 'Add issues' })).toBeVisible();
    expect(await sweepPage(page)).toEqual([]);
  });
});

interface RowProblemsArgs { issue: string }

/** Problems with one row's hover actions: outside the lane card, or overlapping the ID or the status tag. */
function rowHoverProblems({ issue }: RowProblemsArgs): string[] {
  const found: string[] = [];
  const row = document.querySelector(`[data-issue="${issue}"]`);
  if (!row) return [`row for ${issue} is missing`];
  const card = row.closest('section');
  if (!card) return [`row for ${issue} has no lane card`];
  const cardBox = card.getBoundingClientRect();
  const idEl = [...row.querySelectorAll('a, button')].find((el) => el.textContent?.trim() === issue);
  // The link is as wide as its text; its parent is the room the title has.
  const titleEl = row.querySelector('a[title]')?.parentElement;
  const statusEl = row.querySelector('.relative.ml-auto > span');
  if (!idEl || !titleEl || !statusEl) return [`row for ${issue} is missing its ID, title or status element`];
  const idBox = idEl.getBoundingClientRect();
  const statusBox = statusEl.getBoundingClientRect();
  if (titleEl.clientWidth < 150) found.push(`the title of ${issue} is ${titleEl.clientWidth} px`);
  const within = (box: DOMRect) => box.left >= cardBox.left - 0.5 && box.right <= cardBox.right + 0.5
    && box.top >= cardBox.top - 0.5 && box.bottom <= cardBox.bottom + 0.5;
  const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
  const actionButtons = [...row.querySelectorAll('button')]
    .filter((button) => /^(Move (up|down)|Run (one at a time|in parallel)|Options|Remove):/.test(button.getAttribute('aria-label') ?? ''));
  if (actionButtons.length !== 5) found.push(`${issue} shows ${actionButtons.length} actions, expected 5`);
  const actionsWrapper = actionButtons[0]?.parentElement ?? null;
  if (actionsWrapper) {
    const style = getComputedStyle(actionsWrapper);
    if (Number(style.opacity) < 0.99) found.push(`the actions for ${issue} are not visible after hover (opacity ${style.opacity})`);
    if (style.pointerEvents === 'none') found.push(`the actions for ${issue} cannot be clicked after hover`);
  }
  for (const button of actionButtons) {
    const box = button.getBoundingClientRect();
    if (!within(box)) found.push(`"${button.getAttribute('aria-label')}" ends outside the lane card`);
    if (overlaps(box, idBox)) found.push(`"${button.getAttribute('aria-label')}" overlaps the ID`);
    if (overlaps(box, statusBox)) found.push(`"${button.getAttribute('aria-label')}" overlaps the status tag`);
  }
  return found;
}

const HOVER_WIDTHS = [1656, 976, 900, 736, 700, 620, 480, 360] as const;

for (const width of HOVER_WIDTHS) {
  test(`hovering the free-slot and the prerequisites row fits at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openOrders(page, dashboard.baseUrl);
    for (const issue of ['PAN-202', 'PAN-203']) {
      const row = page.locator(`[data-issue="${issue}"]`);
      const before = await row.boundingBox();
      await row.hover();
      // The reveal is a CSS opacity transition: wait for it to finish, not a fixed delay, before
      // reading the actions' final, settled state.
      await page.waitForFunction((id) => {
        const target = document.querySelector(`[data-issue="${id}"] button[aria-label^="Options:"]`);
        const wrapper = target?.parentElement;
        return wrapper ? Number(getComputedStyle(wrapper).opacity) > 0.99 : false;
      }, issue, { timeout: 2000 });
      const problems = await page.evaluate(rowHoverProblems, { issue });
      expect(problems).toEqual([]);
      const after = await row.boundingBox();
      expect(Math.round(after!.height)).toBe(Math.round(before!.height));
    }
  });
}

for (const width of [480, 360] as const) {
  test(`the book menu stays inside the window at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openOrders(page, dashboard.baseUrl);
    await page.getByRole('button', { name: 'More actions' }).click();
    const menu = page.getByRole('menu', { name: 'Book actions' });
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
    await menu.getByRole('menuitem', { name: 'Rename' }).click();
    await expect(page.getByRole('textbox', { name: 'Book name' })).toBeVisible();
  });
}

test.describe('the real side panels', () => {
  test('leave the page 480 px in a 1024 px window, and it sweeps clean', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.addInitScript(() => {
      localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'false');
      // 264 px with its 52 px menu.
      localStorage.setItem('overdeck.ui.leftColumnWidth', '212');
      localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'true');
      localStorage.setItem('overdeck.ui.sessionFeedSidebarWidth', '280');
    });
    await openOrders(page, dashboard.baseUrl);
    const width = await page.locator('main').first().evaluate((main) => main.getBoundingClientRect().width);
    expect(width).toBeGreaterThanOrEqual(479.5);
    expect(width).toBeLessThanOrEqual(481);
    // The page is already 480 px wide from the real side panels, so sweep it directly: no
    // setPageWidth call, which would override a width this test means to prove.
    await expect.poll(() => page.evaluate(pageProblems, '[aria-label="Order books page"]')).toEqual([]);
  });

  test('the default left side leaves the page 622 px in a 1024 px window, and it sweeps clean (PAN-7480)', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.addInitScript(() => localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false'));
    await openOrders(page, dashboard.baseUrl);
    expect(await page.locator('main').first().evaluate((main) => Math.round(main.getBoundingClientRect().width))).toBe(622);
    await expect.poll(() => page.evaluate(pageProblems, '[aria-label="Order books page"]')).toEqual([]);
  });
});
