/**
 * PAN-8038: Order books is a part of Backlog. The three parts share one head, the old address leads
 * to the new one, every function of the page works there, and where a finger can touch no action of
 * a row lies on its title.
 *
 * Runs against an isolated dashboard with `/ws/rpc` closed and a stateful orders API in this file, as
 * pan-7687-order-books.spec.ts does. `npm run build` first: the fixture serves the built frontend
 * from `dist`. To save the pictures:
 *
 *   cd src/dashboard/frontend && PAN8038_SCREENSHOT_DIR=<repo>/docs/screenshots/pan-8038 \
 *     npx playwright test tests/pan-8038-order-books-in-backlog.spec.ts
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pageProblems } from './fixtures/page-sweep.js';

test.describe.configure({ mode: 'parallel', timeout: 120_000 });

/** The status of a Flywheel that is stopped, in the shape of the server: the Flywheel page reads all of it. */
const FLYWHEEL = { ...JSON.parse(readFileSync(new URL('./fixtures/flywheel-board-status.json', import.meta.url), 'utf8')) as object, run: 'idle', orderBook: null };

const NOW = '2026-12-31T12:00:00.000Z';
const TITLES: Record<string, string> = {
  'PAN-301': 'Give every webhook consumer its own retry queue so one slow downstream service cannot stall the rest of the fleet',
  'PAN-302': 'Keep the merge queue moving while one shard retries',
  'PAN-303': 'Open a conversation without loading its whole transcript',
  'PAN-401': 'Explain why a conversation is waiting',
  'ACME-1': 'Move the shared login to the new provider',
};

interface Item { issue: string; lane: 'A' | 'B'; order: number; prereqs: string[]; reVerify: boolean; planAtPickup?: boolean; addedAt: string; addedBy: string }
interface Book {
  id: string;
  name: string;
  status: 'draft' | 'ready' | 'complete';
  posture: 'open' | 'drain';
  items: Item[];
  /** A problem of the book that blocks queueing: the ticket has no home project. */
  homeless?: string;
  /** The issues of the book whose work is done. */
  landed?: string[];
}

const item = (issue: string, order: number): Item => ({ issue, lane: 'A', order, prereqs: [], reVerify: false, addedAt: NOW, addedBy: 'operator' });
const books = (): Book[] => [
  { id: 'release', name: 'Release push', status: 'ready', posture: 'open', items: [item('PAN-301', 1), item('PAN-302', 2), item('PAN-303', 3)] },
  { id: 'next', name: 'Next campaign', status: 'draft', posture: 'open', items: [item('PAN-302', 1)] },
  { id: 'homes', name: 'Shared login', status: 'draft', posture: 'open', items: [item('ACME-1', 1)], homeless: 'ACME-1' },
  { id: 'old', name: 'Performance wave 2', status: 'complete', posture: 'open', items: [item('PAN-303', 1)] },
];

/** The server's answer for a book: its phase follows the status, and the first ready book is active. */
function view(book: Book, all: Book[]) {
  const ready = all.filter((entry) => entry.status === 'ready');
  const phase = book.status === 'draft' ? 'draft' : book.status === 'complete' ? 'archived' : ready[0] === book ? 'active' : 'queued';
  return {
    id: book.id, name: book.name, status: book.status, phase, queuePosition: ready.includes(book) ? ready.indexOf(book) + 1 : null, finished: false,
    project: 'overdeck', projectName: 'Overdeck',
    settings: { laneAConcurrency: 2, posture: book.posture, ...(book.posture === 'drain' ? { postureReason: 'Operator paused new pickup.', postureSetBy: 'operator', postureSetAt: NOW } : {}) },
    items: book.items, createdAt: NOW, updatedAt: NOW,
    progress: {
      total: book.items.length, landed: book.items.filter(({ issue }) => book.landed?.includes(issue)).length, drained: false,
      items: book.items.map(({ issue }) => { const done = book.landed?.includes(issue) ?? false; return { issue, closed: done, parked: false, terminal: done }; }),
    },
    validation: {
      blocks: book.homeless ? [{ code: 'home-missing', issue: book.homeless, issues: [book.homeless], message: `${book.homeless} has no home project.` }] : [],
      warns: [],
    },
  };
}

const node = (issueId: string, rank: number) => ({
  issueId, title: TITLES[issueId], rank, place: rank, line: rank, wait: null, frees: [], blockers: [], heldZones: [], size: 'M', importance: 'medium', score: 90 - rank,
  condition: 'ok', dependsOn: [], effectiveZones: [], suggestedZones: [], why: 'Next in line.', gate: 'auto', planning: 'planned', isEpic: false, inPipeline: false, hasPrd: false, ready: true,
  state: { ready: issueId !== 'PAN-303', planned: issueId !== 'PAN-303', parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, epic: false, gate: 'auto' },
});
const SEQUENCE = { nodes: [node('PAN-301', 1), node('PAN-302', 2), node('PAN-303', 3), node('PAN-401', 4)], edges: [], zones: [], unranked: [], project: 'overdeck', autoPickupBacklog: false, slots: { inUse: 1, free: 3 } };
const FORECAST = { n: 3, inFlight: [], waves: [[{ issue: 'PAN-301', title: TITLES['PAN-301'], size: 'M' }]], lanes: { makespan: 1, blocks: [] } };

const snapshotCacheEntry = (titles: Record<string, string>, derived: Array<{ issueId: string; state: string }>) => ({
  data: {
    sequence: 1, timestamp: NOW, specialists: [], backendPanes: [], derivedIssueStates: derived, agents: [],
    issues: Object.entries(titles).map(([id, title]) => ({
      id, identifier: id, title, createdAt: NOW, updatedAt: NOW, status: 'Todo', state: 'todo',
      priority: 3, labels: [], url: `https://github.test/issues/${id.split('-')[1]}`, source: 'github',
    })),
  },
  timestamp: NOW,
  issuesStripped: false,
});

interface Server {
  /** Every request that changes something, as `METHOD path body`. */
  writes: Array<{ method: string; path: string; body?: unknown }>;
}

async function serve(page: Page, theme: 'light' | 'dark', state: Book[] = books(), titles = TITLES, derived: Array<{ issueId: string; state: string }> = []): Promise<Server> {
  const server: Server = { writes: [] };
  await page.addInitScript(([cache, scheme]) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
    localStorage.setItem('overdeck.ui.theme', scheme as string);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  }, [snapshotCacheEntry(titles, derived), theme] as const);
  // Playwright asks the newest matching route first, so the first one is only the net below the rest.
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  // Every change needs the token of the dashboard's session.
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'test-token' } }));
  await page.route('**/api/linear-mcp-auth', (route) => route.fulfill({ json: { status: 'none' } }));
  await page.route('**/api/cliproxy/status', (route) => route.fulfill({ json: { running: true } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [
    { key: 'overdeck', name: 'Overdeck', path: '/home/dev/Projects/overdeck', issuePrefixes: ['PAN'] },
    { key: 'acme', name: 'Acme', path: '/home/dev/Projects/acme', issuePrefixes: ['ACME'] },
  ] }));
  await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: FLYWHEEL }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/backlog/sequence*', (route) => route.fulfill({ json: SEQUENCE }));
  await page.route('**/api/backlog/sequencer-status*', (route) => route.fulfill({ json: { running: false, total: 0, processed: 0, startedAt: null } }));
  await page.route('**/api/backlog/forecast*', (route) => route.fulfill({ json: FORECAST }));
  await page.route('**/api/issue-homes*', (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as { homes: Record<string, string> };
      server.writes.push({ method: 'POST', path: '/api/issue-homes', body });
      for (const book of state) if (book.homeless && body.homes[book.homeless]) delete book.homeless;
      return route.fulfill({ json: { results: Object.fromEntries(Object.keys(body.homes).map((id) => [id, { saved: true }])) } });
    }
    const sharers = [{ key: 'overdeck', name: 'Overdeck' }, { key: 'acme', name: 'Acme' }];
    return route.fulfill({ json: { shared: {}, homes: {}, tickets: { 'ACME-1': { status: 'missing', sharers, message: '', suggestion: null } } } });
  });
  await page.route(/\/api\/orders(\/|\?|$)/, (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const all = () => state.map((book) => view(book, state));
    if (url.pathname === '/api/orders/backlog-candidates') return route.fulfill({ json: { candidates: [{ issue: 'PAN-401', position: 1, why: TITLES['PAN-401'] }] } });
    if (method === 'GET' && url.pathname === '/api/orders') {
      if (url.searchParams.get('all') === '1') return route.fulfill({ json: { books: all(), reading: 0, failed: [] } });
      // `overdeck` is the server's own project; a second one answers with the same books under its name.
      const project = url.searchParams.get('project') ?? 'overdeck';
      const projectName = project === 'acme' ? 'Acme' : 'Overdeck';
      return route.fulfill({ json: { books: all().map((book) => ({ ...book, project, projectName })), project, projectName } });
    }
    const [, , , bookId, part, issue] = url.pathname.split('/');
    const book = state.find((entry) => entry.id === bookId);
    if (!book) return route.fulfill({ status: 404, json: { error: 'no such book' } });
    if (method === 'GET') return route.fulfill({ json: view(book, state) });
    const body = request.postData() ? request.postDataJSON() as Record<string, never> : undefined;
    server.writes.push({ method, path: url.pathname, ...(body ? { body } : {}) });
    if (part === 'start') return route.fulfill({ json: { runId: 'run-1' } });
    if (part === 'items' && method === 'POST') {
      const added = (body as unknown as { item: { issue: string; lane: 'A' | 'B' } }).item;
      book.items.push({ ...item(added.issue, book.items.length + 1), lane: added.lane });
    } else if (part === 'items' && method === 'DELETE') {
      book.items = book.items.filter((entry) => entry.issue !== decodeURIComponent(issue!));
    } else if (part === 'items') {
      Object.assign(book.items.find((entry) => entry.issue === decodeURIComponent(issue!))!, body);
    } else {
      const change = body as unknown as { status?: Book['status']; settings?: { posture?: Book['posture'] } };
      if (change.status) book.status = change.status;
      if (change.settings?.posture) book.posture = change.settings.posture;
    }
    return route.fulfill({ json: view(book, state) });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  return server;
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

const bookHeading = (page: Page, name: string) => page.getByRole('heading', { name, level: 2 });
const header = (page: Page) => page.locator('[data-section="OrderBookHeader"]');
const bookRow = (page: Page, id: string) => page.locator(`[data-book="${id}"]`);
const issueRow = (page: Page, issue: string) => page.locator(`[data-section="OrderBookIssueList"] [data-issue="${issue}"]`);
const parts = (page: Page) => page.getByRole('group', { name: 'View' });
const part = (page: Page, name: string) => parts(page).getByRole('button', { name, exact: true });
const address = (page: Page) => {
  const url = new URL(page.url());
  return `${url.pathname}${url.search}`;
};

async function open(page: Page, to: string, heading = 'Release push'): Promise<void> {
  await page.goto(`${dashboard.baseUrl}${to}`, { waitUntil: 'domcontentloaded' });
  await expect(bookHeading(page, heading)).toBeVisible({ timeout: 30_000 });
}

/** Nothing on the page scrolls sideways or is cut off, and the window does not scroll either. */
async function fits(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(pageProblems, '[aria-label="Order books page"]')).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

const WIDTHS = [1440, 390] as const;

for (const width of WIDTHS) {
  const height = width === 390 ? 1100 : 900;

  for (const theme of ['light', 'dark'] as const) {
    test(`the three parts share one head, ${theme}, ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height });
      await serve(page, theme);
      await open(page, '/backlog/orders?project=overdeck&book=release');
      const folder = process.env.PAN8038_SCREENSHOT_DIR;
      const shoot = (name: string) => {
        const file = `${name}-${theme}-${width}.png`;
        return page.screenshot({ path: folder ? path.join(folder, file) : testInfo.outputPath(file), animations: 'disabled' });
      };
      // Where the title and the parts start. The bold label of the open part changes the width by a pixel or two.
      const places = async () => {
        const boxes = await Promise.all([page.getByRole('heading', { level: 1, name: 'Backlog' }).boundingBox(), parts(page).boundingBox()]);
        return boxes.map((box) => ({ x: box!.x, y: box!.y, height: box!.height }));
      };

      await expect(part(page, 'Order books')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('sidebar-backlog')).toHaveAttribute('aria-current', 'page');
      await shoot('order-books');
      const onOrders = await places();
      await fits(page);

      await part(page, 'What starts next').click();
      await expect(page.locator('[data-testid="backlog-row"]').first()).toBeVisible();
      expect(address(page)).toBe('/backlog?project=overdeck');
      await shoot('what-starts-next');
      expect(await places()).toEqual(onOrders);
      await expect(page.getByTestId('sidebar-backlog')).toHaveAttribute('aria-current', 'page');

      await part(page, 'Forecast').click();
      await expect(page.getByTestId('forecast-box').first()).toBeVisible();
      expect(address(page)).toBe('/backlog?project=overdeck&view=forecast');
      await shoot('forecast');
      expect(await places()).toEqual(onOrders);
    });
  }

  test(`every function of Order books works under Backlog, ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const server = await serve(page, 'light');
    await open(page, '/backlog/orders?project=overdeck&book=release');
    const sent = async (method: string, path: string, body?: unknown) => {
      await expect.poll(() => server.writes.at(-1)).toEqual({ method, path, ...(body === undefined ? {} : { body }) });
    };
    const patch = (book: string, body: unknown) => sent('PATCH', `/api/orders/${book}`, body);

    // Start the Flywheel.
    await header(page).getByRole('button', { name: 'Start Flywheel' }).click();
    await sent('POST', '/api/orders/release/start');

    // Pause and resume pickup.
    await header(page).getByRole('button', { name: 'Pause pickup' }).click();
    await page.getByLabel('Pause pickup').getByRole('button', { name: 'Pause pickup' }).click();
    await patch('release', { settings: { posture: 'drain', postureReason: 'Operator paused new pickup.' } });
    await page.getByRole('button', { name: 'Resume pickup' }).click();
    await patch('release', { settings: { posture: 'open', postureReason: 'Operator reopened pickup.' } });

    // Add an issue, change its lane and options, and remove it.
    await header(page).getByRole('button', { name: '+ Add issues' }).click();
    const panel = page.getByRole('complementary', { name: 'Add issues' });
    await expect(panel.locator('[data-candidate="PAN-401"]')).toContainText('backlog #1');
    await panel.getByRole('button', { name: 'Add PAN-401' }).click();
    await sent('POST', '/api/orders/release/items', { item: { issue: 'PAN-401', lane: 'A' } });
    await panel.getByRole('button', { name: 'Close Add issues' }).click();
    const added = issueRow(page, 'PAN-401');
    await added.hover();
    await added.getByRole('button', { name: 'Run one at a time: PAN-401' }).click();
    await sent('PATCH', '/api/orders/release/items/PAN-401', { lane: 'B', order: 1 });
    await added.hover();
    await added.getByRole('button', { name: 'Options: PAN-401' }).click();
    await page.getByLabel('Re-check the PRD against main before starting').check();
    await page.getByRole('button', { name: 'Save' }).click();
    await sent('PATCH', '/api/orders/release/items/PAN-401', { prereqs: [], reVerify: true, planAtPickup: false });
    await added.hover();
    await added.getByRole('button', { name: 'Remove: PAN-401' }).click();
    await sent('DELETE', '/api/orders/release/items/PAN-401');
    await expect(added).toHaveCount(0);

    // Move back to draft, queue, archive and restore.
    await header(page).getByRole('button', { name: 'Move back to draft' }).click();
    await patch('release', { status: 'draft' });
    await header(page).getByRole('button', { name: 'Queue book' }).click();
    await patch('release', { status: 'ready' });
    await header(page).getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Archive' }).click();
    await patch('release', { status: 'complete' });
    await page.getByRole('button', { name: /Archived \(\d+\)/ }).click();
    await bookRow(page, 'release').click();
    await header(page).getByRole('button', { name: 'Restore as draft' }).click();
    await patch('release', { status: 'draft' });

    // Choose homes.
    await bookRow(page, 'homes').click();
    await page.getByRole('button', { name: 'Choose homes' }).click();
    const dialog = page.getByRole('dialog', { name: 'Choose homes' });
    await dialog.getByRole('combobox', { name: 'Home project of ACME-1' }).selectOption('acme');
    await dialog.getByRole('button', { name: 'Save 1 home' }).click();
    await sent('POST', '/api/issue-homes', { homes: { 'ACME-1': 'acme' } });
    await expect(dialog).toHaveCount(0);
    await fits(page);
  });
}

test('a second project stays open through the menu entry and the head, and the focus follows the part', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await serve(page, 'light');
  await open(page, '/backlog/orders?project=acme&book=release');
  await page.getByTestId('sidebar-backlog').click();
  await expect(part(page, 'What starts next')).toHaveAttribute('aria-pressed', 'true');
  expect(address(page)).toBe('/backlog?project=acme');

  for (const [name, to] of [
    ['Order books', '/backlog/orders?project=acme'],
    ['Forecast', '/backlog?project=acme&view=forecast'],
    ['Order books', '/backlog/orders?project=acme'],
    ['What starts next', '/backlog?project=acme'],
  ] as const) {
    await part(page, name).focus();
    await page.keyboard.press('Enter');
    await expect(part(page, name)).toHaveAttribute('aria-pressed', 'true');
    await expect(part(page, name)).toBeFocused();
    expect(address(page)).toBe(to);
  }

  // After a press with the mouse the focus moves too, and no ring is drawn.
  await part(page, 'Order books').click();
  await expect(part(page, 'Order books')).toBeFocused();
  expect(await part(page, 'Order books').evaluate((node) => node.matches(':focus-visible'))).toBe(false);
});

// The check of the shared address: `/orders` opens the new one, each change of part keeps the project, and the links lead to a book.
test('the old address opens the book, and the links lead to it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await serve(page, 'light');
  await page.goto(`${dashboard.baseUrl}/activity`, { waitUntil: 'domcontentloaded' });
  await open(page, '/orders?project=overdeck&book=next#top', 'Next campaign');
  expect(address(page)).toBe('/backlog/orders?project=overdeck&book=next');
  expect(new URL(page.url()).hash).toBe('#top');
  await page.goBack();
  await expect(page).toHaveURL(/\/activity$/);
  await page.goForward();
  await expect(bookHeading(page, 'Next campaign')).toBeVisible();

  await part(page, 'Forecast').click();
  expect(address(page)).toBe('/backlog?project=overdeck&view=forecast');
  await page.goBack();
  await expect(bookHeading(page, 'Next campaign')).toBeVisible();
  expect(address(page)).toBe('/backlog/orders?project=overdeck&book=next');

  // The list says in which book an issue waits, and the Flywheel page links to that book.
  await part(page, 'What starts next').click();
  expect(address(page)).toBe('/backlog?project=overdeck');
  const listed = page.locator('[data-testid="backlog-row"][data-issue-id="PAN-303"]');
  await expect(listed).toContainText('in order book Release push');
  await page.getByTestId('sidebar-flywheel').click();
  await page.getByRole('link', { name: 'Open in Order books' }).click();
  await expect(bookHeading(page, 'Release push')).toBeVisible();
  expect(address(page)).toBe('/backlog/orders?project=overdeck&book=release');

  // An issue removed here has no book in the list, without a reload.
  const row = issueRow(page, 'PAN-303');
  await row.hover();
  await row.getByRole('button', { name: 'Remove: PAN-303' }).click();
  await expect(row).toHaveCount(0);
  await part(page, 'What starts next').click();
  await expect(listed).toBeVisible();
  await expect(listed).not.toContainText('Release push');
});

test.describe('where a finger can touch (#7133)', () => {
  test.use({ hasTouch: true });

  for (const width of WIDTHS) {
    test(`a tap on a title opens the issue and removes nothing, ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const server = await serve(page, 'light');
      await open(page, '/backlog/orders?project=overdeck&book=release');
      const row = issueRow(page, 'PAN-301');
      // The word for the state of the issue, the same as in the other views.
      await expect(row).toContainText('Not started');
      const more = row.getByRole('button', { name: 'More: PAN-301' });
      await expect(more).toBeVisible();
      await expect(row.getByRole('button', { name: 'Remove: PAN-301' })).toBeHidden();

      const title = row.getByRole('link', { name: TITLES['PAN-301'] });
      const box = (await title.boundingBox())!;
      // Also the right end of the title, where the three actions lay.
      for (const share of [0.05, 0.35, 0.65, 0.95]) {
        await page.touchscreen.tap(box.x + box.width * share, box.y + box.height / 2);
        await expect(page.getByTestId('issue-drawer')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
      }
      expect(server.writes).toEqual([]);

      await more.tap();
      const menu = page.getByRole('menu', { name: 'Actions for PAN-301' });
      await expect(menu).toBeVisible();
      const place = (await menu.boundingBox())!;
      expect(place.x >= 0 && place.x + place.width <= width, JSON.stringify(place)).toBe(true);
      const folder = process.env.PAN8038_SCREENSHOT_DIR;
      const file = `touch-menu-light-${width}.png`;
      await page.screenshot({ path: folder ? path.join(folder, file) : testInfo.outputPath(file), animations: 'disabled' });
      await menu.getByRole('menuitem', { name: 'Remove' }).tap();
      await expect.poll(() => server.writes).toEqual([{ method: 'DELETE', path: '/api/orders/release/items/PAN-301' }]);
      await fits(page);
    });
  }
});

test('without touch a row shows its three actions on hover and no button More', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await serve(page, 'light');
  await open(page, '/backlog/orders?project=overdeck&book=release');
  const row = issueRow(page, 'PAN-301');
  await row.hover();
  for (const name of ['Run one at a time: PAN-301', 'Options: PAN-301', 'Remove: PAN-301']) {
    await expect(row.getByRole('button', { name })).toBeVisible();
  }
  await expect(row.getByRole('button', { name: 'More: PAN-301' })).toBeHidden();
});

// The picture of the user guide (images/order-books/page-*.png): a book at work, with both lanes.
for (const theme of ['light', 'dark'] as const) {
  test(`a book at work, the picture of the user guide, ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const titles: Record<string, string> = {
      'PAN-501': 'Read the order book list from one issue snapshot',
      'PAN-502': 'Keep the merge queue moving while one shard retries',
      'PAN-503': 'Editor bar offers a primary action for each step',
      'PAN-504': 'Ship step shows merge readiness in one line',
      'PAN-505': 'Keyboard path through all three steps',
      'PAN-506': 'Empty states for each step',
      'PAN-507': 'Move step state to the shared read model',
      'PAN-508': 'Remove the old issue cockpit route',
    };
    const entry = (issue: string, lane: 'A' | 'B', order: number, more: Partial<Item> = {}): Item => ({ ...item(issue, order), lane, ...more });
    const campaign: Book[] = [
      {
        id: 'redesign', name: 'Workflow redesign', status: 'ready', posture: 'open', landed: ['PAN-501', 'PAN-502'],
        items: [
          entry('PAN-501', 'A', 1), entry('PAN-502', 'A', 2), entry('PAN-503', 'A', 3), entry('PAN-504', 'A', 4), entry('PAN-505', 'A', 5),
          entry('PAN-506', 'A', 6, { prereqs: ['PAN-505'] }), entry('PAN-507', 'B', 1), entry('PAN-508', 'B', 2),
        ],
      },
      { id: 'hardening', name: 'Hardening', status: 'ready', posture: 'open', items: [item('PAN-303', 1)] },
      { id: 'next', name: 'Next campaign', status: 'draft', posture: 'open', items: [item('PAN-302', 1)] },
    ];
    await serve(page, theme, campaign, { ...TITLES, ...titles }, [
      { issueId: 'PAN-501', state: 'closed' }, { issueId: 'PAN-502', state: 'closed' },
      { issueId: 'PAN-503', state: 'in-review' }, { issueId: 'PAN-504', state: 'working' }, { issueId: 'PAN-507', state: 'working' },
    ]);
    await page.addInitScript(() => localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'false'));
    await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: { ...FLYWHEEL, run: 'running' } }));
    await open(page, '/backlog/orders?project=overdeck&book=redesign', 'Workflow redesign');
    await expect(issueRow(page, 'PAN-505')).toContainText('Waiting for a free slot (2 of 2 running)');
    await expect(issueRow(page, 'PAN-506')).toContainText('Waiting for PAN-505');
    const folder = process.env.PAN8038_SCREENSHOT_DIR;
    const file = `guide-page-${theme}.png`;
    await page.screenshot({ path: folder ? path.join(folder, file) : testInfo.outputPath(file), animations: 'disabled' });
    await fits(page);
  });
}
