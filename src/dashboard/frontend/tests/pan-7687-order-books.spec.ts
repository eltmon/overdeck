/**
 * PAN-7687: the list of books stays reachable while issues are added, and a draft that can be
 * queued stands out in it.
 *
 * Runs against an isolated dashboard with `/ws/rpc` closed, as pan-7627-orders-finished.spec.ts
 * does. `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * Every case takes its picture before it checks anything, so a run on an older build fails its
 * checks and still leaves the pictures. To save them:
 *
 *   cd src/dashboard/frontend && PAN7687_SCREENSHOT_DIR=<repo>/docs/screenshots/pan-7687/after \
 *     npx playwright test tests/pan-7687-order-books.spec.ts
 *
 * The pictures in `before/` were taken on the build before the page changed.
 */
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pageProblems } from './fixtures/page-sweep.js';

test.describe.configure({ mode: 'parallel', timeout: 120_000 });

const NOW = '2026-12-27T12:00:00.000Z';
const TITLES = [
  'Read the order book list from one issue snapshot',
  'Keep the merge queue moving while one shard retries',
  'Open a conversation without loading its whole transcript',
  'Send phone notifications for questions only',
  'Cache the backlog sequence between two reads',
  'Show the reason next to every skipped check',
  'Give each browser tab its own zoom level',
  'Draw the delivery chart on the server',
  'Sort archived books by the day they finished',
];
const CANDIDATE_TITLES = ['Explain why a conversation is waiting', 'Let the resources page follow one agent', 'Name the model in every cost row'];

type Phase = 'active' | 'queued' | 'draft' | 'archived';

function book(id: string, name: string, phase: Phase, first: number, count: number, options: { landed?: number; position?: number; blocks?: number } = {}) {
  const { landed = 0, position = null, blocks = 0 } = options;
  const issues = Array.from({ length: count }, (_, index) => `PAN-${first + index}`);
  return {
    id, name, phase, queuePosition: position, finished: false,
    status: phase === 'archived' ? 'complete' : phase === 'draft' ? 'draft' : 'ready',
    settings: { laneAConcurrency: 2, posture: 'open' },
    items: issues.map((issue, index) => ({ issue, lane: 'A', order: index + 1, prereqs: [], reVerify: false, addedAt: NOW, addedBy: 'operator' })),
    createdAt: NOW, updatedAt: NOW,
    progress: { total: count, landed, drained: landed === count, items: issues.map((issue, index) => ({ issue, closed: index < landed, parked: false, terminal: index < landed })) },
    validation: { blocks: issues.slice(0, blocks).map((issue) => ({ code: 'issue-not-open', issue, message: `${issue} could not be found. Correct the number or remove it from the book.` })), warns: [] },
  };
}

const OVERDECK = [
  book('2026-12-20-factory', 'Finish the software factory campaign', 'active', 301, 9, { landed: 4, position: 1 }),
  book('2026-12-27-many-projects', 'Many projects', 'draft', 311, 9),
  book('2026-12-26-phone', 'Phone follow-ups', 'draft', 321, 5, { landed: 2, blocks: 1 }),
  book('2026-12-27-ci', 'Faster CI, tests and dashboard', 'draft', 331, 8, { landed: 5 }),
  book('2026-11-30-performance', 'Performance wave 2', 'archived', 341, 9, { landed: 9 }),
];
const OPEN_BOOK = OVERDECK[1]!;

const snapshotCacheEntry = () => ({
  data: {
    sequence: 1, timestamp: NOW, specialists: [], backendPanes: [], derivedIssueStates: [], agents: [],
    issues: [
      ...OVERDECK.flatMap(({ items }) => items.map(({ issue }, index) => [issue, TITLES[index]!] as const)),
      ...CANDIDATE_TITLES.map((title, index) => [`PAN-${401 + index}`, title] as const),
    ].map(([id, title]) => ({
      id, identifier: id, title, createdAt: NOW, updatedAt: NOW, status: 'Todo', state: 'todo',
      priority: 3, labels: [], url: `https://github.test/issues/${id.split('-')[1]}`, source: 'github',
    })),
  },
  timestamp: NOW,
  issuesStripped: false,
});

async function openOrders(page: Page, baseUrl: string, query: string, theme: 'light' | 'dark'): Promise<void> {
  await page.addInitScript(([cache, scheme]) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
    localStorage.setItem('overdeck.ui.theme', scheme as string);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  }, [snapshotCacheEntry(), theme] as const);
  // Playwright asks the newest matching route first, so the first one is only the net below the rest.
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/linear-mcp-auth', (route) => route.fulfill({ json: { status: 'none' } }));
  await page.route('**/api/cliproxy/status', (route) => route.fulfill({ json: { running: true } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: 'overdeck', name: 'Overdeck', path: '/home/dev/Projects/overdeck' }] }));
  await page.route(/\/api\/orders(\?|$)/, (route) => route.fulfill({ json: { books: OVERDECK, project: 'overdeck', projectName: 'Overdeck' } }));
  await page.route('**/api/orders/backlog-candidates*', (route) => route.fulfill({
    json: { candidates: CANDIDATE_TITLES.map((why, index) => ({ issue: `PAN-${401 + index}`, position: index + 1, why })) },
  }));
  await page.route('**/api/backlog/sequence*', (route) => route.fulfill({ json: { nodes: [], edges: [], zones: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}/orders?${query}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: OPEN_BOOK.name })).toBeVisible({ timeout: 30_000 });
}

const candidate = (page: Page) => page.locator('[data-candidate="PAN-401"]');

/** Opens Add issues. The page before this issue opened it by itself for a draft. */
async function openPanel(page: Page): Promise<void> {
  if (!(await candidate(page).isVisible())) await page.getByRole('button', { name: '+ Add issues' }).click();
  await expect(candidate(page)).toBeVisible();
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

/** The side panels take their share of the window, so the page is narrower than these. */
const WIDTHS = [1440, 1100, 390] as const;

for (const theme of ['light', 'dark'] as const) {
  for (const width of WIDTHS) {
    const shoot = async (page: Page, name: string, outputPath: (file: string) => string) => {
      const file = `${name}-${theme}-${width}.png`;
      const folder = process.env.PAN7687_SCREENSHOT_DIR;
      await page.screenshot({ path: folder ? path.join(folder, file) : outputPath(file), animations: 'disabled' });
    };
    const start = async (page: Page, query: string) => {
      await page.setViewportSize({ width, height: width === 390 ? 1200 : 900 });
      await openOrders(page, dashboard.baseUrl, query, theme);
    };

    test(`draft on opening, ${theme}, ${width}px`, async ({ page }, testInfo) => {
      await start(page, `project=overdeck&book=${OPEN_BOOK.id}`);
      await shoot(page, 'draft', (file) => testInfo.outputPath(file));
      await expect(candidate(page)).toHaveCount(0);
      const row = page.locator(`[data-book="${OPEN_BOOK.id}"]`);
      await expect(row).toBeVisible();
      await expect(row).toContainText('Draft · ready to queue · 9 issues');
      await expect(page.locator('[data-book="2026-12-27-ci"]')).toContainText('Draft · ready to queue · 3 of 8 still to do');
      await expect(page.locator('[data-book="2026-12-26-phone"]')).not.toContainText('ready to queue');
      expect(await page.evaluate(pageProblems)).toEqual([]);
    });

    test(`adding issues, ${theme}, ${width}px`, async ({ page }, testInfo) => {
      await start(page, `project=overdeck&book=${OPEN_BOOK.id}`);
      await openPanel(page);
      await shoot(page, 'adding', (file) => testInfo.outputPath(file));
      expect(await page.evaluate(pageProblems)).toEqual([]);
    });
  }
}
