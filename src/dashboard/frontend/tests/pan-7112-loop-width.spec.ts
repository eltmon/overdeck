/**
 * PAN-7112 WI-1: Work Loop picks its columns from the page's width, not the window's (FR-2): three
 * columns from 960 px, a tab strip and one column below it. Work's loading screen fits too (FR-1).
 *
 * Seeded as in tests/pan-7061-work-width.spec.ts: a cached snapshot with `/ws/rpc` closed. Runs
 * against an isolated dashboard; `npm run build` first.
 */
import { expect, test, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { SWEEP_VIEWPORT, setPageWidth, sweepPage } from './fixtures/page-sweep.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const ISO = new Date().toISOString();
const PROJECTS = [{ key: 'overdeck', name: 'Overdeck', path: '/srv/overdeck', linearTeam: 'PAN' }];

function issue(identifier: string, state: 'todo' | 'in_progress' | 'in_review', extra: Record<string, unknown> = {}) {
  return {
    id: identifier, identifier, title: `${identifier} work loop columns shrink until an issue cannot be read when the page is narrow`,
    state, status: { todo: 'Todo', in_progress: 'In Progress', in_review: 'In Review' }[state],
    priority: 2, labels: ['enhancement', 'area:dashboard'], url: 'https://example.com/issues/1',
    createdAt: ISO, updatedAt: ISO, source: 'github',
    project: { id: 'overdeck', name: 'overdeck', color: '#3366ff' }, ...extra,
  };
}

const pr = (number: number, extra: Record<string, unknown> = {}) =>
  ({ number, url: `https://example.com/pull/${number}`, reviewState: 'approved', checks: 'green', mergeable: true, state: 'open', ...extra });

// One issue or more in each of the four Issues groups, one question with two options, three pull requests.
const SNAPSHOT = {
  sequence: 1, timestamp: ISO, specialists: [], backendPanes: [],
  issues: [
    issue('PAN-7101', 'in_progress'),
    issue('PAN-7102', 'in_progress'),
    issue('PAN-7103', 'todo', { hasPlan: true, planningComplete: true }), issue('PAN-7104', 'todo', { hasPlan: true, planningComplete: true }),
    issue('PAN-7105', 'todo'), issue('PAN-7106', 'todo'),
    issue('PAN-7107', 'in_review'), issue('PAN-7108', 'in_review'), issue('PAN-7109', 'in_review'),
  ],
  derivedIssueStates: [
    { issueId: 'PAN-7102', state: 'working' },
    { issueId: 'PAN-7107', state: 'ready', pr: pr(7207) },
    { issueId: 'PAN-7108', state: 'changes-requested', pr: pr(7208, { reviewState: 'changes-requested', checks: 'red' }) },
    { issueId: 'PAN-7109', state: 'in-review', pr: pr(7209, { reviewState: 'review-requested', checks: 'pending' }) },
  ],
  agents: [
    {
      id: 'agent-pan-7101', issueId: 'PAN-7101', role: 'work', status: 'running', model: 'claude-opus-5-6', startedAt: ISO, lastActivity: ISO,
      pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'],
      pendingAskUserQuestion: {
        toolUseId: 'tu-7101', askedAt: ISO,
        questions: [{
          question: 'Which layout should the narrow Loop page use when the side panels are open?',
          options: [
            { label: 'Three tabs with one column', description: 'Each tab gets the whole page width.' },
            { label: 'A sideways-scrolling row of columns', description: 'Every column stays mounted.' },
          ],
        }],
      },
    },
    { id: 'agent-pan-7102', issueId: 'PAN-7102', role: 'work', status: 'running', model: 'claude-opus-5-6', startedAt: ISO, lastActivity: ISO },
  ],
} as unknown as DashboardSnapshot;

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

async function openLoop(page: Page, baseUrl: string, { loading = false } = {}): Promise<void> {
  await page.addInitScript((entry) => {
    if (entry) localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, loading ? null : { data: SNAPSHOT, timestamp: ISO, issuesStripped: false });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: PROJECTS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  // Loading: the socket stays open and never answers, so the first snapshot never arrives.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => { if (!loading) void ws.close(); });
  await page.goto(`${baseUrl}/work/loop`);
}

const columns = (page: Page) => page.locator('[data-testid^="loop-col-"]');

/** Three columns are on the page: every seeded row is there. */
async function expectSeededRows(page: Page): Promise<void> {
  await setPageWidth(page, 1656);
  await expect(columns(page)).toHaveCount(3);
  await expect(page.getByTestId('loop-issue-row')).toHaveCount(9);
  for (const group of ['needs', 'progress', 'todo', 'backlog']) {
    await expect(page.getByTestId(`loop-issue-group-${group}`).getByTestId('loop-issue-row').first()).toBeVisible();
  }
  await expect(page.getByTestId('loop-queue-row')).toHaveCount(1);
  await expect(page.getByTestId('loop-queue-row')).toContainText('Three tabs with one column');
  await expect(page.getByTestId('loop-pr-row')).toHaveCount(3);
}

for (const [tab, row, count] of [['Issues', 'loop-issue-row', 9], ['Queue', 'loop-queue-row', 1], ['PRs', 'loop-pr-row', 3]] as const) {
  test(`sweeps clean with the ${tab} tab selected`, async ({ page }) => {
    await openLoop(page, dashboard.baseUrl);
    await expect(page.getByTestId('loop-page')).toBeVisible({ timeout: 30_000 });
    await expectSeededRows(page);
    expect(await sweepPage(page, [1656, 976, 960])).toEqual([]);

    await setPageWidth(page, 736);
    await page.getByRole('tablist', { name: 'Loop columns' }).getByRole('tab', { name: tab }).click();
    await expect(page.getByTestId(row)).toHaveCount(count);
    expect(await sweepPage(page, [736, 480, 375, 360])).toEqual([]);
    await expect(page.getByTestId(row)).toHaveCount(count);
  });
}

test('shows three columns with readable issue text from 960 px, and tabs with one column below it', async ({ page }) => {
  await openLoop(page, dashboard.baseUrl);
  await expect(page.getByTestId('loop-page')).toBeVisible({ timeout: 30_000 });
  await expectSeededRows(page);
  const tabs = page.getByRole('tablist', { name: 'Loop columns' });

  for (const width of [1656, 976, 960]) {
    await setPageWidth(page, width);
    await expect(columns(page), `${width} px`).toHaveCount(3);
    await expect(tabs).toHaveCount(0);
    const textWidths = await page.getByTestId('loop-issue-row').evaluateAll((rows) => rows.map((el) => el.children[1].getBoundingClientRect().width));
    expect(textWidths).toHaveLength(9);
    expect(Math.min(...textWidths), `narrowest issue text at ${width} px`).toBeGreaterThanOrEqual(110);
    // PAN-8025: "Plan and start…" stands on two lines in a narrow column, inside its button.
    const cutOff = await page.getByTestId('loop-start').evaluateAll((buttons) => buttons.filter((button) => button.scrollHeight > button.clientHeight || button.scrollWidth > button.clientWidth).length);
    expect(cutOff, `cut off at ${width} px`).toBe(0);
  }
  for (const width of [736, 480, 375, 360]) {
    await setPageWidth(page, width);
    await expect(columns(page), `${width} px`).toHaveCount(1);
    await expect(tabs).toBeVisible();
  }
});

test("Work's loading screen sweeps clean", async ({ page }) => {
  await openLoop(page, dashboard.baseUrl, { loading: true });
  const bars = page.locator('#work-panel .animate-pulse');
  await expect(bars.first()).toBeVisible({ timeout: 30_000 });
  expect(await sweepPage(page)).toEqual([]);
  await expect(bars.first()).toBeVisible();
  await expect(page.getByTestId('loop-page')).toHaveCount(0);
});
