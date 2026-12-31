/**
 * PAN-8168: the address of an issue while the project list is slow or fails, at 1440 and 390 px (a narrow window, not a
 * phone): the line at once, the drawer after 5 seconds, and Try again when the list could not be read.
 *
 * On an isolated dashboard with a seeded store. `npm run build` first. Pictures go to docs/screenshots/pan-8168/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { seedSimplePage, snapshotEntry, type SeededIssue } from './fixtures/simple-issue.js';

test.setTimeout(120_000);

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8168');
const WIDTHS = [1440, 390] as const;
const TITLE = 'Remember the last open project';
const ISSUES = [{
  id: 'PAN-1', title: TITLE, derived: { state: 'planned', planWritten: true },
  issue: { hasPlan: true, description: 'When Overdeck opens, it shows the first project of the list. It should open the project that was open last, also after a restart.' },
}] as SeededIssue[];
const PROJECTS = [{ key: 'overdeck', name: 'overdeck', path: '/home/dev/overdeck', githubRepo: 'acme/overdeck', issuePrefixes: ['PAN'] }];
const FAILED = 'Overdeck could not read the list of your projects, so parts of this issue are missing.';
/** The drawer comes after 5 seconds, which is as long as Playwright waits by default. */
const DRAWER_WAIT = { timeout: 15_000 };

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ context }) => {
  await Promise.all(context.pages().map((page) => page.unrouteAll({ behavior: 'ignoreErrors' })));
});

/** How the server answers `GET /api/registered-projects`. A test changes it. */
interface ProjectList {
  answer: 'list' | 'error' | Promise<void>;
  /** Called when a read arrives that has to wait for its answer. */
  onHeld?: () => void;
}

/** Opens the list of Work, so that it is the page that was open last. */
async function prepare(page: Page, list: ProjectList, width: number): Promise<void> {
  await seedSimplePage(page, ISSUES);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => {
    ws.onMessage((raw) => {
      for (const frame of [JSON.parse(raw.toString()) as Record<string, unknown>].flat()) {
        const reply = (body: object) => ws.send(JSON.stringify({ requestId: String(frame['id']), ...body }));
        if (frame['_tag'] === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
        if (frame['_tag'] !== 'Request') continue;
        if (frame['tag'] === WS_METHODS.getSnapshot) reply({ _tag: 'Exit', exit: { _tag: 'Success', value: snapshotEntry(ISSUES).data } });
        if (frame['tag'] === WS_METHODS.replayEvents) reply({ _tag: 'Exit', exit: { _tag: 'Success', value: [] } });
      }
    });
  });
  await page.route('**/api/registered-projects', async (route) => {
    if (list.answer === 'error') return route.fulfill({ status: 500, json: { error: 'Internal error' } });
    if (list.answer !== 'list') {
      list.onHeld?.();
      await list.answer;
    }
    return route.fulfill({ json: PROJECTS });
  });
  // The search window reads the issues itself.
  await page.route((url) => url.pathname === '/api/issues', (route) => route.fulfill({ json: snapshotEntry(ISSUES).data.issues }));
  await page.route('**/api/backlog/issue-state?*', (route) => route.fulfill({ json: {
    issueId: 'PAN-1', gate: 'auto', planning: 'planned', inSequence: true, constraint: null,
    state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto' },
  } }));
  await page.route('**/api/command-deck/activity/PAN-1*', (route) => route.fulfill({ json: { issueId: 'PAN-1', totalCost: 0, sections: [] } }));
  await pollNeedsYouRoutes(page);
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/questions', (route) => route.fulfill({ json: { questions: [], endedIds: [] } }));
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 0, agentCount: 0, activeCount: 0, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } } }));
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  await page.goto(`${dashboard.baseUrl}/work/list`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('main')).toContainText('PAN-1', { timeout: 30_000 });
}

/** From now on every read of the list waits for `release`. `held` resolves when the first such read has arrived. */
function hold(list: ProjectList): { release: () => void; held: Promise<void> } {
  let release = () => {};
  const held = new Promise<void>((resolve) => { list.onHeld = resolve; });
  list.answer = new Promise<void>((resolve) => { release = resolve; });
  return { release, held };
}

const drawer = (page: Page): Locator => page.getByTestId('issue-drawer');
const notice = (page: Page): Locator => drawer(page).getByTestId('issue-project-notice');

/** Loads the address of the issue: the line has the focus and is all that the page shows. */
async function openAddress(page: Page): Promise<void> {
  await page.goto(`${dashboard.baseUrl}/issues/PAN-1`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('main').getByRole('status')).toBeFocused({ timeout: 30_000 });
  await expect(page.locator('main')).toHaveText('Opening PAN-1…');
  await expect(drawer(page)).toHaveCount(0);
}

/** Nothing in `part` ends outside it, and the window does not scroll sideways. */
async function fits(page: Page, part: Locator): Promise<void> {
  await expect.poll(() => part.evaluate((root) => {
    const bounds = root.getBoundingClientRect();
    const found = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 ? ['the window scrolls sideways'] : [];
    for (const element of root.querySelectorAll('button, h2, h3, p, span')) {
      if (!element.checkVisibility({ visibilityProperty: true }) || element.closest('.sr-only')) continue;
      const box = element.getBoundingClientRect();
      if (box.width > 0 && (box.left < bounds.left - 0.5 || box.right > bounds.right + 0.5)) found.push(element.textContent!.trim().slice(0, 40));
    }
    return found;
  })).toEqual([]);
}

async function picture(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  for (const theme of ['light', 'dark']) {
    await page.evaluate((dark) => {
      document.documentElement.classList.add('no-transitions');
      document.documentElement.classList.toggle('dark', dark);
    }, theme === 'dark');
    await page.screenshot({ path: path.join(PICTURES, `${name}-${theme}.png`), animations: 'disabled' });
  }
}

/** Presses Try again while the answer of the list is held, and only then gives the answer with `release`. */
async function tryAgain(page: Page, release: () => void): Promise<void> {
  await notice(page).getByRole('button', { name: 'Try again' }).click();
  // Only the press gives these words: a read the page sends on its own after a failure does not show them. Check them
  // before the release, because after it such a read gets the list too and the notice goes away without a press.
  await expect(notice(page).getByRole('button', { name: 'Trying again…' })).toBeVisible();
  release();
  await expect(notice(page)).toHaveCount(0);
  await expect(drawer(page).getByRole('button', { name: 'Full page' })).toBeVisible();
  await expect(drawer(page).getByRole('heading', { level: 2, name: TITLE })).toBeVisible();
}

for (const width of WIDTHS) {
  test(`a slow list: the line, then the drawer, and Full page when the list comes, at ${width} px`, async ({ page }) => {
    const list: ProjectList = { answer: 'list' };
    await prepare(page, list, width);
    const { release } = hold(list);
    await openAddress(page);
    await picture(page, `opening-${width}`);

    await expect(drawer(page).getByRole('heading', { level: 2, name: TITLE })).toBeVisible(DRAWER_WAIT);
    await expect(page).toHaveURL(/\/issues\/PAN-1$/);
    await expect(page.getByText('Opening PAN-1…')).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await expect(drawer(page).getByRole('button', { name: 'Full page' })).toHaveCount(0);
    await drawer(page).evaluate((element) => { element.dataset['sameDrawer'] = 'yes'; });

    // Before the pictures: a list that is held for 20 seconds counts as failed.
    release();
    await expect(drawer(page).getByRole('button', { name: 'Full page' })).toBeVisible();
    await expect(drawer(page)).toHaveAttribute('data-same-drawer', 'yes');
    await expect(page).toHaveURL(/\/issues\/PAN-1$/);
    await fits(page, drawer(page));
    await picture(page, `drawer-${width}`);
  });

  test(`a failing list: the drawer says so, and Try again reads it, at ${width} px`, async ({ page }) => {
    const list: ProjectList = { answer: 'list' };
    await prepare(page, list, width);
    list.answer = 'error';
    await openAddress(page);
    await expect(notice(page)).toContainText(FAILED, DRAWER_WAIT);
    // At once: a read the page sends on its own must not get the list before the press.
    const { release } = hold(list);
    await expect(notice(page)).not.toContainText(/500|HTTP|Internal/);
    await fits(page, drawer(page));
    await picture(page, `failed-${width}`);
    await tryAgain(page, release);
  });

  test(`a failing list, and an issue from the search window: the same sentence, at ${width} px`, async ({ page }) => {
    const list: ProjectList = { answer: 'error' };
    await prepare(page, list, width);
    await page.keyboard.press('/');
    const search = page.getByRole('dialog', { name: 'Search' });
    await search.getByPlaceholder('Search Overdeck').fill('PAN-1');
    await search.getByText(TITLE, { exact: true }).click();
    await expect(notice(page)).toContainText(FAILED);
    await expect(notice(page).getByRole('button', { name: 'Try again' })).toBeVisible();
  });
}

test('a failing list, and an automatic read just before the press: Try again still reads it', async ({ page }) => {
  const list: ProjectList = { answer: 'list' };
  await prepare(page, list, 1440);
  list.answer = 'error';
  await openAddress(page);
  await expect(notice(page)).toContainText(FAILED, DRAWER_WAIT);
  const { release, held } = hold(list);
  // The page asks again by itself, up to 16 seconds later.
  await held;
  await expect(notice(page).getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
  await tryAgain(page, release);
});
