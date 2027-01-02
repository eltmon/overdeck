/**
 * PAN-7687: the list of books stays reachable while issues are added, and a draft that can be
 * queued stands out in it. All projects lists the books of every project.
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
 * The pictures in `before/` were taken on the build before the page changed. The case of a finished
 * draft (PAN-7734) saves its two with PAN7734_SCREENSHOT_DIR=<repo>/docs/screenshots/pan-7734.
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

const PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', books: OVERDECK },
  { key: 'mind-your-now', name: 'Mind Your Now', books: [
    book('2026-12-18-calendar', 'Calendar sync, second round', 'active', 501, 6, { landed: 2, position: 1 }),
    book('2026-12-22-onboarding', 'Shorter onboarding', 'queued', 511, 4, { position: 2 }),
  ] },
  { key: 'botland', name: 'Botland', books: [
    book('2026-12-24-season', 'Winter season', 'draft', 521, 7),
    book('2026-11-12-leagues', 'Leagues', 'archived', 531, 12, { landed: 12 }),
  ] },
  ...['Auricle', 'DFAI', 'Krux', 'Lexerra', 'OKF', 'Website', 'A project with a very long name that does not fit in one row']
    .map((name) => ({ key: name.toLowerCase().replaceAll(' ', '-'), name, books: [] })),
];
const booksOf = ({ key, name, books }: typeof PROJECTS[number]) => books.map((entry) => ({ ...entry, project: key, projectName: name }));
/** What `?all=1` answers: an archived book says how many issues it has and nothing more. */
const ALL_ROWS = PROJECTS.flatMap(booksOf).map(({ id, name, project, projectName, phase, queuePosition, finished, items, settings, progress, validation }) => ({
  id, name, project, projectName, phase, queuePosition, finished, items,
  ...(phase === 'archived' ? {} : { settings, progress }),
  ...(phase === 'draft' ? { validation } : {}),
}));

const snapshotCacheEntry = () => ({
  data: {
    sequence: 1, timestamp: NOW, specialists: [], backendPanes: [], derivedIssueStates: [], agents: [],
    issues: [
      ...PROJECTS.flatMap(({ books }) => books).flatMap(({ items }) => items.map(({ issue }, index) => [issue, TITLES[index % TITLES.length]!] as const)),
      ...CANDIDATE_TITLES.map((title, index) => [`PAN-${401 + index}`, title] as const),
    ].map(([id, title]) => ({
      id, identifier: id, title, createdAt: NOW, updatedAt: NOW, status: 'Todo', state: 'todo',
      priority: 3, labels: [], url: `https://github.test/issues/${id.split('-')[1]}`, source: 'github',
    })),
  },
  timestamp: NOW,
  issuesStripped: false,
});

async function openOrders(page: Page, baseUrl: string, query: string, theme: 'light' | 'dark', more: typeof OVERDECK = []): Promise<void> {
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
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: PROJECTS.map(({ key, name }) => ({ key, name, path: `/home/dev/Projects/${key}` })) }));
  await page.route(/\/api\/orders(\?|$)/, (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get('all') === '1') return route.fulfill({ json: { books: ALL_ROWS, reading: 0, failed: [] } });
    const project = PROJECTS.find(({ key }) => key === query.get('project')) ?? PROJECTS[0]!;
    return route.fulfill({ json: { books: booksOf({ ...project, books: [...project.books, ...more] }), project: project.key, projectName: project.name } });
  });
  await page.route('**/api/orders/backlog-candidates*', (route) => route.fulfill({
    json: { candidates: CANDIDATE_TITLES.map((why, index) => ({ issue: `PAN-${401 + index}`, position: index + 1, why })) },
  }));
  await page.route('**/api/backlog/sequence*', (route) => route.fulfill({ json: { nodes: [], edges: [], zones: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}/backlog/orders?${query}`, { waitUntil: 'domcontentloaded' });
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

/**
 * Window widths. The side panels take their share: 1700 gives a page of 1280 px or more, which
 * shows the list, the book and Add issues side by side, and 1440 one between 900 and 1279 px.
 */
const WIDTHS = [1700, 1440, 1100, 390] as const;
const pageWidth = (page: Page) => page.getByRole('region', { name: 'Order books page' }).evaluate((element) => element.clientWidth);

for (const theme of ['light', 'dark'] as const) {
  test(`a finished draft stands under Finished, ${theme} (PAN-7734)`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1700, height: 900 });
    const landed = book('2026-12-15-reading', 'Reading list clean-up', 'draft', 351, 6, { landed: 6 });
    await openOrders(page, dashboard.baseUrl, `project=overdeck&book=${OPEN_BOOK.id}`, theme, [landed]);
    const list = page.getByRole('navigation', { name: 'Order books' });
    await expect(list.locator(`[data-book="${landed.id}"]`)).toBeVisible();
    const file = `order-books-${theme}.png`;
    const folder = process.env.PAN7734_SCREENSHOT_DIR;
    await page.screenshot({ path: folder ? path.join(folder, file) : testInfo.outputPath(file), animations: 'disabled' });
    await expect(list.getByRole('heading', { level: 2 })).toHaveText(['Active', 'Drafts', 'Finished', '▸ Archived (1)']);
    await expect(list.locator('h2:text-is("Finished") + [data-book]')).toContainText('Finished · all 6 landed');
    expect(await page.evaluate(pageProblems)).toEqual([]);
  });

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

      const own = await pageWidth(page);
      // Beside the book the panel is in view already, so opening it does not move the page.
      if (own >= 1280) await expect(page.getByRole('button', { name: '+ New book' })).toBeInViewport({ ratio: 1 });
      if (width === 1700) expect(own).toBeGreaterThanOrEqual(1280);
      if (width === 1440) expect(own >= 900 && own < 1280, `a page of ${own}px`).toBe(true);
      // Under 1280 px the list folds to one line; from there on it has its own column.
      const row = page.locator(`[data-book="${OPEN_BOOK.id}"]`);
      const fold = page.getByRole('button', { name: '▸ 4 books, 3 drafts' });
      if (own >= 1280) await expect(fold).toBeHidden();
      else {
        await expect(row).toBeHidden();
        await fold.click();
      }
      await expect(row).toBeVisible();
      await expect(candidate(page)).toBeVisible();
      await shoot(page, 'adding-list', (file) => testInfo.outputPath(file));
      expect(await page.evaluate(pageProblems)).toEqual([]);
    });

    test(`all projects, ${theme}, ${width}px`, async ({ page }, testInfo) => {
      await start(page, `all=1&project=overdeck&book=${OPEN_BOOK.id}`);
      await shoot(page, 'all-projects', (file) => testInfo.outputPath(file));
      const order = await page.locator('[data-book]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-project')));
      expect(order).toEqual(['mind-your-now', 'overdeck', 'mind-your-now', 'botland', 'overdeck', 'overdeck', 'overdeck']);
      await expect(page.locator('[data-book="2026-12-24-season"]')).toContainText('Botland');
      expect(await page.evaluate(pageProblems)).toEqual([]);

      await page.getByLabel('Order book project: All projects').click();
      const menu = page.getByRole('dialog', { name: 'Choose a project' });
      await expect(menu.getByRole('menuitem').first()).toContainText('All projects');
      await shoot(page, 'project-choice', (file) => testInfo.outputPath(file));
      expect(await page.evaluate(pageProblems)).toEqual([]);
      const box = (await menu.boundingBox())!;
      expect(box.x >= 0 && box.x + box.width <= width, JSON.stringify(box)).toBe(true);
      await menu.getByLabel('Search projects').fill('mind');
      await menu.getByRole('menuitem', { name: /Mind Your Now/ }).click();
      await expect(page.getByRole('heading', { name: 'Calendar sync, second round' })).toBeVisible();
      await expect(page).toHaveURL(/\?project=mind-your-now$/);
    });
  }
}
