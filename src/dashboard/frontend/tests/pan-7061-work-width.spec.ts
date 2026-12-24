/**
 * PAN-7061: Work's Board and List stay readable at every page width — a
 * sideways-scrolling Board with column buttons below 1164px, wrapping card
 * badge/action rows, a touch swipe that scrolls instead of dragging, an
 * outline drag highlight that never widens the board, and stacked List rows
 * and tiles below 1100px/700px.
 *
 * Vitest applies no layout, so this spec proves the widths in a real browser.
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). `npm run build` first: the
 * fixture serves the built frontend from `dist`.
 *
 * Seeding follows tests/pan-6511-board-answers.spec.ts: `EventRouter` reads
 * the `pan-snapshot-cache-v1` localStorage entry on mount, so an
 * `addInitScript`-seeded snapshot fills the store instantly; `/ws/rpc` is
 * closed so the real (empty) bootstrap never replaces it.
 */

import { test, expect, type Browser, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { waitForDelayedBanner } from './fixtures/delayed-banner.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(180_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint by 15px.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ISO = new Date(NOW).toISOString();

const REGISTERED_PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/srv/overdeck', linearTeam: 'PAN' },
];

const LONG_TITLE = 'Work board and list: columns shrink until cards are unreadable when the page is narrow';

function issue(identifier: string, state: 'todo' | 'in_progress' | 'in_review' | 'done', extra: Record<string, unknown> = {}) {
  const status = { todo: 'Todo', in_progress: 'In Progress', in_review: 'In Review', done: 'Done' }[state];
  return {
    id: identifier, identifier, title: LONG_TITLE, state, status,
    priority: 2, labels: ['enhancement', 'area:dashboard'], url: 'https://example.com/issues/1',
    createdAt: ISO, updatedAt: ISO, source: 'github',
    project: { id: 'overdeck', name: 'overdeck', color: '#3366ff' }, ...extra,
  };
}

function agent(issueId: string, extra: Record<string, unknown> = {}) {
  return {
    id: `agent-${issueId.toLowerCase()}`, issueId, role: 'work', status: 'running',
    model: 'claude-opus-5-6', startedAt: ISO, lastActivity: ISO, ...extra,
  };
}

function pr(number: number, extra: Record<string, unknown> = {}) {
  return { number, url: 'https://example.com/pull/1', reviewState: 'approved', checks: 'green', mergeable: true, state: 'open', ...extra };
}

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1, timestamp: ISO, specialists: [],
    backendPanes: [{ id: 'p1', issue: 'PAN-7061', role: 'work', agentId: 'agent-pan-7061', state: 'working', harness: 'claude-code' }],
    issues: [
      issue('PAN-7001', 'todo', { hasPlan: true, planningComplete: true }), issue('PAN-7002', 'todo'),
      issue('PAN-7061', 'in_progress', { taskCounts: { completed: 3, total: 9 } }),
      issue('PAN-7062', 'in_progress'), issue('PAN-7063', 'in_progress'),
      issue('PAN-7071', 'in_review'), issue('PAN-7072', 'in_review'), issue('TOGETHER-12345', 'in_review'),
      issue('PAN-7073', 'in_review'),
      issue('PAN-7081', 'done'),
    ],
    derivedIssueStates: [
      { issueId: 'PAN-7061', state: 'working' },
      { issueId: 'PAN-7062', state: 'working', attention: 'stuck' },
      { issueId: 'PAN-7063', state: 'working', attention: 'api-error' },
      { issueId: 'PAN-7071', state: 'ready', pr: pr(1) },
      { issueId: 'PAN-7072', state: 'changes-requested', attention: 'stuck', pr: pr(2, { reviewState: 'changes_requested' }) },
      { issueId: 'TOGETHER-12345', state: 'ready', pr: pr(3) },
      { issueId: 'PAN-7073', state: 'merged' },
      { issueId: 'PAN-7081', state: 'merged' },
    ],
    agents: [
      agent('PAN-7061', { lifecycle: { hasLivePane: true } }),
      agent('PAN-7062', { status: 'stopped', paused: true, pausedReason: 'x' }),
      agent('PAN-7063', { status: 'stopped', lifecycle: { canResumeSession: true } }),
      agent('PAN-7072', { status: 'stopped', lifecycle: { canResumeSession: true } }),
    ],
  } as unknown as DashboardSnapshot;
}

async function installFixtures(page: Page, opts: { theme?: 'light' | 'dark' } = {}): Promise<void> {
  const { theme = 'light' } = opts;
  const cacheEntry = { data: buildSnapshot(), timestamp: ISO };
  await page.addInitScript(([entry, scheme]) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', scheme as string);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, [cacheEntry, theme] as const);
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({ response, json });
  });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: REGISTERED_PROJECTS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function newPage(browser: Browser, viewport = { width: 1440, height: 900 }, extra: Record<string, unknown> = {}) {
  const context = await browser.newContext({ viewport, ...extra });
  return { context, page: await context.newPage() };
}

/** Mount every card's action row: without this, Backlog/Plan/Done cards have no buttons to check. */
async function mountActionRows(page: Page): Promise<void> {
  await page.evaluate(() => document.querySelectorAll('[data-component="issue-card"]').forEach((card) => {
    card.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    card.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  }));
}

/** Resizes the viewport until `#work-panel` has the target width (D-2: no ResizeObserver reads it for us). */
async function setWorkPanelWidth(page: Page, target: number): Promise<void> {
  let width = target + 48;
  for (let i = 0; i < 8; i += 1) {
    await page.setViewportSize({ width: Math.max(320, Math.round(width)), height: 900 });
    const actual = await page.evaluate(() => document.getElementById('work-panel')!.clientWidth);
    const diff = target - actual;
    if (Math.abs(diff) < 0.5) return;
    width += diff;
  }
  const actual = await page.evaluate(() => document.getElementById('work-panel')!.clientWidth);
  throw new Error(`#work-panel never converged on ${target}px (stuck at ${actual}px)`);
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

/** One read of every Board rule at the current width (FR-1 to FR-4); returns the problems found. */
function boardWidthProblems(): string[] {
  const found: string[] = [];
  const board = document.querySelector<HTMLElement>('[data-testid="board-columns"]');
  const workPanel = document.getElementById('work-panel');
  if (!board || !workPanel) return ['board-columns or #work-panel is not in the DOM'];

  const boardWidth = board.clientWidth;
  const nav = document.querySelector<HTMLElement>('[data-testid="board-column-nav"]');
  const navVisible = !!nav && nav.getClientRects().length > 0;

  // FR-3/FR-4: at or above 1164px the five columns fit with no sideways scroll and a hidden
  // nav; below it each column is 220px, only the board scrolls, and the nav shows.
  if (boardWidth >= 1164) {
    if (navVisible) found.push(`FR-3: the column nav shows at a board width of ${boardWidth}px`);
    if (board.scrollWidth > board.clientWidth + 1) found.push(`FR-3: the board scrolls sideways at a board width of ${boardWidth}px`);
  } else {
    if (!navVisible) found.push(`FR-5: the column nav is hidden at a board width of ${boardWidth}px`);
    for (const column of document.querySelectorAll<HTMLElement>('[data-testid^="droppable-column-"]')) {
      const width = column.getBoundingClientRect().width;
      if (Math.abs(width - 220) > 1) found.push(`FR-4: ${column.dataset.testid} is ${width}px, not 220px`);
    }
  }
  if (workPanel.scrollWidth > workPanel.clientWidth + 1) found.push(`FR-4: #work-panel scrolls sideways at a board width of ${boardWidth}px`);

  // FR-1/FR-2: every card shows its whole ID on one line, has a title box at least 160px wide,
  // and no content or button passes the card's own edge.
  for (const card of document.querySelectorAll<HTMLElement>('[data-component="issue-card"]')) {
    const cardBox = card.getBoundingClientRect();
    const id = card.querySelector<HTMLElement>('[data-component="board-card-badge-row"] .font-mono');
    if (id && (id.getClientRects().length !== 1 || id.scrollWidth > id.clientWidth + 1)) {
      found.push(`FR-1: ${id.textContent} wraps or is cut at a board width of ${boardWidth}px`);
    }
    const title = card.querySelector<HTMLElement>('h3');
    if (title && title.clientWidth < 159.5) found.push(`FR-1: a card title box is ${title.clientWidth}px at a board width of ${boardWidth}px`);
    for (const el of card.querySelectorAll<HTMLElement>('button, a')) {
      if (el.getClientRects().length === 0) continue;
      const box = el.getBoundingClientRect();
      if (box.left < cardBox.left - 0.5 || box.right > cardBox.right + 0.5) {
        found.push(`FR-2: "${el.textContent?.trim()}" passes its card's edge at a board width of ${boardWidth}px`);
      }
    }
    if (card.scrollWidth > card.clientWidth + 1) found.push(`FR-2: a card's content is wider than the card at a board width of ${boardWidth}px`);
  }
  return found;
}

test.describe('PAN-7061 Board sweep', () => {
  test('every card and the column layout pass FR-1 to FR-4 from 375 to 1656px', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board?project=overdeck`);
    await expect(page.locator('[data-testid="board-columns"]')).toBeVisible({ timeout: 30_000 });
    // Guard against every selector below silently matching nothing (an empty sweep is a
    // trivial pass, not a proof): the seed's 9 Overdeck-project issues (TOGETHER-12345 is a
    // different project and is filtered out by ?project=overdeck), an attention label, a
    // paused badge and a ready card's Review changes button must all actually be on the page.
    await expect(page.locator('[data-component="issue-card"]')).toHaveCount(9);
    await expect(page.getByTestId('card-attention-PAN-7062')).toBeVisible();
    await expect(page.getByTestId('card-paused-PAN-7062')).toBeVisible();
    await mountActionRows(page);
    await expect(page.getByTestId('board-review-changes-PAN-7071')).toBeVisible();

    for (const width of [375, 480, 736, 976, 1216, 1220, 1300, 1400, 1500, 1600, 1656]) {
      await setWorkPanelWidth(page, width);
      await mountActionRows(page);
      await expect.poll(() => page.evaluate(boardWidthProblems), { message: `width ${width}` }).toEqual([]);
    }
    await closeContextQuietly(context);
  });

  test("WI-2's wrap classes are required: the sweep fails once they are removed", async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board?project=overdeck`);
    await expect(page.locator('[data-testid="board-columns"]')).toBeVisible({ timeout: 30_000 });
    await setWorkPanelWidth(page, 1600);
    await mountActionRows(page);

    // Strip only WI-2's own classes (the badge row and the action row), not the unrelated
    // labels row elsewhere in the card, which also happens to use flex-wrap.
    await page.evaluate(() => {
      for (const row of document.querySelectorAll<HTMLElement>('[data-component="board-card-badge-row"], [data-component="board-card-action-row"]')) {
        row.classList.remove('flex-wrap');
        for (const child of row.querySelectorAll<HTMLElement>('.flex-wrap')) child.classList.remove('flex-wrap');
      }
    });
    const problems = await page.evaluate(boardWidthProblems);
    expect(problems.some((p) => p.startsWith('FR-2:'))).toBe(true);
    await closeContextQuietly(context);
  });
});

test.describe('PAN-7061 column buttons and drag', () => {
  test('clicking Done scrolls the board to it without moving the page', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board?project=overdeck`);
    await expect(page.locator('[data-testid="board-columns"]')).toBeVisible({ timeout: 30_000 });
    await setWorkPanelWidth(page, 480);

    const before = await page.evaluate(() => [window.scrollX, window.scrollY]);
    await page.getByTestId('board-column-nav').getByRole('button', { name: /Done/ }).click();
    await expect.poll(() => page.evaluate(() => {
      const board = document.querySelector('[data-testid="board-columns"]')!.getBoundingClientRect();
      const column = document.querySelector('[data-testid="droppable-column-done"]')!.getBoundingClientRect();
      return column.left >= board.left - 0.5 && column.right <= board.right + 0.5;
    })).toBe(true);
    expect(await page.evaluate(() => [window.scrollX, window.scrollY])).toEqual(before);
    await closeContextQuietly(context);
  });

  test('a touch swipe over a card scrolls the board and starts no drag', async ({ browser }) => {
    const { context, page } = await newPage(browser, { width: 480, height: 844 }, { hasTouch: true });
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board?project=overdeck`);
    await expect(page.locator('[data-testid="board-columns"]')).toBeVisible({ timeout: 30_000 });
    await setWorkPanelWidth(page, 480);

    // PAN-7002 is a plain "todo" issue, so it sits in the first (Backlog) column — the only
    // column still on screen at 480px of board width. A card further right (e.g. PAN-7061,
    // the in_progress column) is already scrolled out of view and its bounding box lies
    // outside the viewport, which CDP's touch synthesis rejects.
    await waitForDelayedBanner(page);
    const title = page.locator('[data-testid="issue-card-PAN-7002"] h3');
    const box = (await title.boundingBox())!;
    const cdp = await context.newCDPSession(page);
    const y = Math.round(box.y + box.height / 2);
    const dispatch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: Math.round(x), y, radiusX: 5, radiusY: 5 }] });
    const startX = Math.round(box.x + box.width / 2);
    await dispatch('touchStart', startX);
    await page.waitForTimeout(50);
    for (let dx = 5; dx <= 150; dx += 5) {
      await dispatch('touchMove', startX - dx);
      await page.waitForTimeout(8);
    }

    // Check mid-gesture: after touchEnd any drag overlay would be gone regardless of whether
    // one ever started, so this assertion is meaningless after the touch has finished.
    await expect.poll(() => page.evaluate(() => document.querySelector('[data-testid="board-columns"]')!.scrollLeft), { timeout: 10_000 }).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.querySelectorAll('.rotate-2').length)).toBe(0);
    await dispatch('touchEnd', startX - 150);
    await closeContextQuietly(context);
  });

  test('dragging a card over the last column never widens the board', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board?project=overdeck`);
    await expect(page.locator('[data-testid="board-columns"]')).toBeVisible({ timeout: 30_000 });
    await setWorkPanelWidth(page, 1656);

    await waitForDelayedBanner(page);
    const card = page.locator('[data-testid="issue-card-PAN-7081"]');
    const box = (await card.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 12, { steps: 4 });

    await expect(page.locator('[data-testid="droppable-column-done"]')).toHaveClass(/outline-primary\/40/);
    expect(await page.evaluate(() => {
      const board = document.querySelector('[data-testid="board-columns"]')!;
      return board.scrollWidth - board.clientWidth;
    })).toBeLessThanOrEqual(1);

    await page.mouse.up();
    await closeContextQuietly(context);
  });
});

/** One read of every List rule at the current width (FR-7/FR-8); returns the problems found. */
function listWidthProblems(): string[] {
  const found: string[] = [];
  // The outer pipeline-view section never shows the rows' own sideways overflow: the row
  // list sits in its own scrolling div (scrollContainerRef, the sibling right after
  // pipeline-filter-row), which absorbs it before it reaches the section.
  const scrollContainer = document.querySelector<HTMLElement>('[data-component="pipeline-filter-row"]')?.nextElementSibling as HTMLElement | null;
  if (!scrollContainer) return ['no pipeline list scroll container'];
  if (scrollContainer.scrollWidth > scrollContainer.clientWidth + 1) {
    found.push(`FR-8: the List scrolls sideways by ${scrollContainer.scrollWidth - scrollContainer.clientWidth}px`);
  }

  for (const row of document.querySelectorAll<HTMLElement>('[data-component="issue-row"]')) {
    const id = row.querySelector<HTMLElement>('.font-mono');
    if (id && id.scrollWidth > id.clientWidth + 1) found.push(`FR-7: a row's ID "${id.textContent}" is cut`);
  }
  // Every row's title box is at least 180px, read generically off every clamped title span.
  for (const title of document.querySelectorAll<HTMLElement>('[data-component="issue-row"] h3, [data-component="issue-row"] .line-clamp-2')) {
    if (title.clientWidth < 179.5) found.push(`FR-7: a row's title box is ${title.clientWidth}px`);
  }
  for (const tile of document.querySelectorAll<HTMLElement>('[data-component="metric-tile"]')) {
    const eyebrow = tile.querySelector<HTMLElement>('.eyebrow');
    if (eyebrow && eyebrow.scrollWidth > eyebrow.clientWidth + 1) found.push(`FR-8: the "${eyebrow.textContent}" tile label is cut`);
  }
  const search = document.querySelector<HTMLElement>('[data-component="pipeline-search-trigger"]');
  const startAgent = document.querySelector<HTMLElement>('[data-component="pipeline-start-agent"]');
  if (search && startAgent && search.getBoundingClientRect().right > startAgent.getBoundingClientRect().left + 0.5) {
    found.push('FR-8: the search control overlaps Start agent');
  }
  return found;
}

test.describe('PAN-7061 List sweep', () => {
  test('every row and tile pass FR-7 and FR-8 from 375 to 1656px', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/list?project=overdeck`);
    await expect(page.locator('[data-component="issue-row"]').first()).toBeVisible({ timeout: 30_000 });
    // Guard against the sweep trivially passing because its selectors matched nothing. The
    // List shows only active work: PAN-7001/7002 (Backlog phase) and PAN-7081 (done) are
    // excluded by the default phase filter, and TOGETHER-12345 by ?project=overdeck.
    const rowCount = await page.locator('[data-component="issue-row"]').count();
    expect(rowCount).toBe(6);
    expect(await page.locator('[data-component="issue-row"] .line-clamp-2').count()).toBe(rowCount);
    await expect(page.locator('[data-component="metric-tile"]').first()).toBeVisible();

    for (const width of [375, 480, 736, 976, 1099, 1100, 1300, 1656]) {
      await setWorkPanelWidth(page, width);
      await expect.poll(() => page.evaluate(listWidthProblems), { message: `width ${width}` }).toEqual([]);
    }
    await closeContextQuietly(context);
  });
});

test.describe('PAN-7061 Board list view (Cycle: All)', () => {
  test('rows stack below 700px of list width', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board?project=overdeck`);
    await expect(page.locator('[data-testid="board-columns"]')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'All', exact: true }).click();
    await expect(page.locator('[data-component="virtualized-issue-list"]')).toBeVisible({ timeout: 30_000 });
    // Guard against the sweep trivially passing because its title selector matched nothing.
    await expect(page.locator('[data-component="virtualized-issue-list"] .line-clamp-2').first()).toBeVisible();

    for (const width of [375, 480, 736]) {
      await setWorkPanelWidth(page, width);
      await expect.poll(() => page.evaluate(() => {
        const found: string[] = [];
        const list = document.querySelector<HTMLElement>('[data-component="virtualized-issue-list"]')!;
        if (list.scrollWidth > list.clientWidth + 1) found.push(`the Board list view scrolls sideways by ${list.scrollWidth - list.clientWidth}px`);
        for (const title of list.querySelectorAll<HTMLElement>('.line-clamp-2')) {
          if (title.getBoundingClientRect().width < list.clientWidth - 40) {
            found.push(`a title box is ${title.getBoundingClientRect().width}px in a ${list.clientWidth}px list`);
          }
        }
        return found;
      }), { message: `width ${width}` }).toEqual([]);
    }
    await closeContextQuietly(context);
  });
});
