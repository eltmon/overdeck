/**
 * PAN-7627: the Order books page says what is left of a draft. A finished draft offers Archive, a
 * partly finished one counts what is left and can be queued, and one with an issue that was closed
 * without its work names that issue and cannot be queued.
 *
 * Runs against an isolated dashboard with `/ws/rpc` closed, as pan-7060-orders-width.spec.ts does.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * Every case takes its picture before it checks anything, so a run on an older build fails its
 * checks and still leaves the pictures. To save them:
 *
 *   cd src/dashboard/frontend && PAN7627_SCREENSHOT_DIR=<repo>/docs/screenshots/pan-7627/after \
 *     npx playwright test tests/pan-7627-orders-finished.spec.ts
 *
 * `PAN7627_OLD_SERVER=1` answers with the findings and suggestions the server gave before this
 * issue. The pictures in `before/` were taken with it, on the build before the page changed.
 */
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.describe.configure({ mode: 'parallel', timeout: 120_000 });

const PROJECT_KEY = 'overdeck';
const NOW = '2026-12-27T12:00:00.000Z';
const OLD_SERVER = process.env.PAN7627_OLD_SERVER === '1';

const TITLES: Record<string, string> = {
  'PAN-301': 'Read the order book list from one issue snapshot',
  'PAN-302': 'Keep the merge queue moving while one shard retries',
  'PAN-303': 'Open a conversation without loading its whole transcript',
  'PAN-304': 'Send phone notifications for questions only',
  'PAN-305': 'Cache the backlog sequence between two reads',
  'PAN-306': 'Show the reason next to every skipped check',
  'PAN-307': 'Give each browser tab its own zoom level',
  'PAN-308': 'Draw the delivery chart on the server',
  'PAN-309': 'Sort archived books by the day they finished',
  'PAN-401': 'Explain why a conversation is waiting',
  'PAN-402': 'Let the resources page follow one agent',
  'PAN-403': 'Name the model in every cost row',
};
const ALL = Object.keys(TITLES).filter((id) => id.startsWith('PAN-3'));

interface Case {
  name: 'finished' | 'partly' | 'abandoned';
  title: string;
  issues: string[];
  landed: string[];
  abandoned: string[];
  check: (page: Page) => Promise<void>;
}

const header = (page: Page) => page.locator('[data-section="OrderBookHeader"]');
const listRow = (page: Page) => page.locator('[data-book="book-draft"]');

const CASES: Case[] = [
  {
    name: 'finished',
    title: 'Performance wave 2',
    issues: ALL,
    landed: ALL,
    abandoned: [],
    check: async (page) => {
      await expect(header(page).getByText('Finished', { exact: true })).toBeVisible();
      await expect(header(page).getByText('All 9 landed. Nothing left to start.')).toBeVisible();
      await expect(header(page).getByRole('button', { name: 'Archive' })).toBeEnabled();
      await expect(header(page).getByRole('button', { name: 'Queue book' })).toHaveCount(0);
      await expect(page.locator('[data-notice="problems"]')).toHaveCount(0);
      await expect(listRow(page).getByText('Finished · all 9 landed')).toBeAttached();
    },
  },
  {
    name: 'partly',
    title: 'Faster CI, tests and dashboard',
    issues: ALL.slice(0, 8),
    landed: ALL.slice(0, 5),
    abandoned: [],
    check: async (page) => {
      await expect(header(page).getByText('3 of 8 still to do.', { exact: false })).toBeVisible();
      await expect(header(page).getByRole('button', { name: 'Queue book' })).toBeEnabled();
      await expect(page.locator('[data-notice="problems"]')).toHaveCount(0);
      await expect(listRow(page)).toContainText('Draft · ready to queue · 3 of 8 still to do');
    },
  },
  {
    name: 'abandoned',
    title: 'Phone follow-ups',
    issues: ALL.slice(0, 4),
    landed: ALL.slice(0, 2),
    abandoned: ['PAN-303'],
    check: async (page) => {
      const closed = page.locator('[data-issue="PAN-303"]');
      await expect(closed.getByText('Closed', { exact: true })).toBeVisible();
      await expect(closed.getByText('not done')).toBeVisible();
      await expect(page.getByRole('button', { name: /Show 2 landed/ })).toBeVisible();
      const problems = page.locator('[data-notice="problems"]');
      await expect(problems.getByText('PAN-303 was closed without its work being done. Remove it from the book, or reopen it.')).toBeVisible();
      await expect(problems.getByRole('button', { name: 'Remove' })).toBeVisible();
      await expect(header(page).getByRole('button', { name: 'Queue book' })).toBeDisabled();
      await expect(listRow(page).getByText('Draft · 1 of 4 still to do · 1 to fix')).toBeAttached();
    },
  },
];

function draft({ title, issues, landed, abandoned }: Case) {
  const items = issues.map((issue, index) => (
    { issue, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: NOW, addedBy: 'operator' }));
  const closed = [...landed, ...abandoned];
  const drained = closed.length === issues.length;
  const blocks = OLD_SERVER
    ? closed.map((issue) => ({ code: 'issue-not-open', issue, message: `${issue} is not open` }))
    : abandoned.map((issue) => ({
      code: 'issue-abandoned', issue, message: `${issue} was closed without its work being done. Remove it from the book, or reopen it.`,
    }));
  return {
    id: 'book-draft', name: title, status: 'draft', phase: 'draft', queuePosition: null, finished: drained,
    settings: { laneAConcurrency: 2, posture: 'open' }, items, createdAt: NOW, updatedAt: NOW,
    progress: {
      total: issues.length,
      landed: OLD_SERVER ? closed.length : landed.length,
      drained,
      items: issues.map((issue) => ({
        issue, closed: closed.includes(issue), parked: false, terminal: closed.includes(issue),
        ...(abandoned.includes(issue) && !OLD_SERVER ? { abandoned: true } : {}),
      })),
    },
    validation: { blocks, warns: [] },
  };
}

function snapshotCacheEntry(entry: Case) {
  const issues = Object.entries(TITLES).map(([id, title]) => ({
    id, identifier: id, title, createdAt: NOW, updatedAt: NOW, status: 'Todo', state: 'todo',
    priority: 3, labels: [], url: `https://github.test/issues/${id.split('-')[1]}`, source: 'github',
  }));
  const derivedIssueStates = [...entry.landed, ...entry.abandoned].map((issueId) => ({ issueId, state: 'closed' }));
  return {
    data: { sequence: 1, timestamp: NOW, specialists: [], backendPanes: [], issues, derivedIssueStates, agents: [] },
    timestamp: NOW,
    issuesStripped: false,
  };
}

const CANDIDATES = ['PAN-401', 'PAN-402', 'PAN-403'].map((issue, index) => ({
  issue, rank: 14 + index * 9, why: TITLES[issue], ...(OLD_SERVER ? {} : { position: index + 1 }),
}));

async function openDraft(page: Page, baseUrl: string, entry: Case, theme: 'light' | 'dark'): Promise<void> {
  await page.addInitScript(([cache, scheme]) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
    localStorage.setItem('overdeck.ui.theme', scheme as string);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  }, [snapshotCacheEntry(entry), theme] as const);
  // Playwright asks the newest matching route first, so the first one is only the net below the rest.
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/linear-mcp-auth', (route) => route.fulfill({ json: { status: 'none' } }));
  await page.route('**/api/cliproxy/status', (route) => route.fulfill({ json: { running: true } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: PROJECT_KEY, name: 'Overdeck', path: '/home/dev/Projects/overdeck' }] }));
  await page.route(/\/api\/orders(\?|$)/, (route) => route.fulfill({ json: { books: [draft(entry)], project: PROJECT_KEY } }));
  await page.route('**/api/orders/backlog-candidates*', (route) => route.fulfill({ json: { candidates: CANDIDATES } }));
  await page.route('**/api/backlog/sequence*', (route) => route.fulfill({ json: { nodes: [], edges: [], zones: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}/backlog/orders?project=${PROJECT_KEY}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: entry.title })).toBeVisible({ timeout: 30_000 });
  // PAN-7687: the panel opens with a click only.
  await page.getByRole('button', { name: '+ Add issues' }).click();
  await expect(page.locator('[data-candidate="PAN-401"]')).toBeAttached();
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

for (const entry of CASES) {
  for (const theme of ['light', 'dark'] as const) {
    for (const width of [1440, 390] as const) {
      test(`${entry.name} draft, ${theme}, ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: width === 390 ? 1200 : 900 });
        await openDraft(page, dashboard.baseUrl, entry, theme);
        const file = `${entry.name}-${theme}-${width}.png`;
        const folder = process.env.PAN7627_SCREENSHOT_DIR;
        await page.screenshot({ path: folder ? path.join(folder, file) : testInfo.outputPath(file), animations: 'disabled' });
        await entry.check(page);
        await expect(page.locator('[data-candidate="PAN-401"]')).toContainText('backlog #1');
        await expect(page.locator('[data-candidate="PAN-403"]')).toContainText('backlog #3');
      });
    }
  }
}
