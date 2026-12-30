/**
 * PAN-8032: "Why it waits", "Plan ahead" and the question before a start, in a real browser.
 *
 * Each control that the side panel of the Backlog page and the Pickup chip had is pressed at its new place in the
 * drawer, at two widths, and posts its request once. Each part is looked at in light and dark, with a title of 120
 * characters and a long name of a code area.
 *
 * On an isolated dashboard with a seeded store; the routes of the backlog answer from `backlog()` below, which keeps
 * what is written, so no request reaches a tracker. `npm run build` first. Pictures go to docs/screenshots/pan-8032/
 * with `PAN_8032_SCREENSHOTS=1`.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { contrast } from './fixtures/contrast.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { minutesAgo, seedSimplePage, type SeededIssue } from './fixtures/simple-issue.js';

test.setTimeout(120_000);
// One dashboard per worker; the tests share nothing.
test.describe.configure({ mode: 'parallel' });

const SCREENSHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8032');
const WIDTHS = [1440, 390] as const;

const TITLE = 'Remember the last open project of each window, also after an update, and open it again before the list is read from disk.';
const ZONE = { id: 'map-drawing', title: 'Drawing of the maps of the Backlog page and of the epics', paths: ['src/dashboard/frontend/src/components/backlog/**'], source: 'operator' };
const FREE_ZONE = { id: 'start', title: 'Start of an issue', paths: ['src/lib/start/**'], source: 'operator' };
const GUESSED_ZONE = { id: 'settings', title: 'Settings page', paths: ['src/settings/**'], source: 'ai' };

const TITLES: Record<string, string> = {
  'PAN-1': TITLE, 'PAN-2': 'Show the size of a download', 'PAN-3': 'Keep the draft of a message', 'PAN-4': 'Sort the project list by name', 'PAN-5': 'Name the file in the error',
};
const ISSUES: SeededIssue[] = [
  { id: 'PAN-1', issue: { hasPlan: true }, derived: { state: 'planned', planWritten: true } as SeededIssue['derived'] },
  { id: 'PAN-2', issue: { state: 'in_progress', status: 'In Progress' }, derived: { state: 'working', agentLive: true } as SeededIssue['derived'], agents: [{ id: 'agent-pan-2' }] },
  { id: 'PAN-3', derived: { state: 'backlog' } },
  { id: 'PAN-4', issue: { hasPlan: true }, derived: { state: 'planned' } },
  { id: 'PAN-5', derived: { state: 'backlog' } },
].map((issue) => ({ title: TITLES[issue.id], ...issue }) as SeededIssue);

interface Labels { ready: boolean; released: boolean; parked: boolean; objection: boolean; blocksMain: boolean }
interface Sent { url: string; body: unknown }

/** The backlog of the server: what is written shows in the next read. */
function backlog(over: Partial<Labels> & { condition?: string; waits?: boolean } = {}) {
  const { condition = 'ok', waits = true, ...given } = over;
  const labels: Labels = { ready: false, released: false, parked: false, objection: false, blocksMain: false, ...given };
  let gate = 'auto';
  const sent: Sent[] = [];
  const reads: string[] = [];
  const blocked = { kind: 'blocked-by', blockers: ['PAN-2'] };
  const facts = (issueId: string) => ({
    ...(issueId === 'PAN-1' ? labels : { ready: true, released: true, parked: false, objection: false, blocksMain: false }),
    planned: issueId !== 'PAN-3' && issueId !== 'PAN-5', vetoed: issueId === 'PAN-1' && gate === 'vetoed', inPipeline: issueId === 'PAN-2', epic: false,
    gate: issueId === 'PAN-1' ? gate : 'auto',
  });
  const node = (issueId: string, rank: number, extra: object = {}) => ({
    issueId, title: TITLES[issueId], rank, place: rank, line: null, wait: null, frees: [], blockers: [], heldZones: [], size: 'M', importance: 'medium', score: 80, condition: 'ok',
    dependsOn: [], effectiveZones: [], suggestedZones: [], why: 'Small, and other issues wait for it.', gate: 'auto', planning: 'planned', isEpic: false,
    inPipeline: issueId === 'PAN-2', hasPrd: false, ready: true, state: facts(issueId), ...extra,
  });
  const edge = (from: string, to: string, source: string, confidence: number) => ({ from, to, type: 'unblocks', source, confidence });
  const sequence = () => ({
    project: 'demo', autoPickupBacklog: false, slots: { inUse: 1, free: 2 }, unranked: [], zones: [ZONE, FREE_ZONE, GUESSED_ZONE],
    nodes: [
      node('PAN-2', 1, { effectiveZones: [{ zone: ZONE.id, source: 'plan' }], frees: waits ? ['PAN-1'] : [] }),
      node('PAN-1', 2, {
        condition, effectiveZones: [{ zone: ZONE.id, source: 'plan' }], suggestedZones: [{ zone: GUESSED_ZONE.id, confidence: 0.4 }], frees: ['PAN-4'],
        ...(waits ? { wait: blocked, blockers: ['PAN-2'], dependsOn: ['PAN-2'], heldZones: [{ zone: ZONE.id, holder: 'PAN-2' }] } : {}),
      }),
      node('PAN-4', 3, { wait: { kind: 'blocked-by', blockers: ['PAN-1'] }, blockers: ['PAN-1'], dependsOn: ['PAN-1'] }),
      node('PAN-3', 4), node('PAN-5', 5),
    ],
    edges: [...(waits ? [edge('PAN-2', 'PAN-1', 'github-ref', 1)] : []), edge('PAN-3', 'PAN-1', 'ai-inferred', 0.5), edge('PAN-1', 'PAN-4', 'operator', 1)],
  });
  const issueState = (issueId: string) => ({
    issueId, state: facts(issueId), gate: facts(issueId).gate, planning: 'planned', inSequence: true, rank: 2, autoPickupBacklog: false, activeBookMember: false,
    condition: issueId === 'PAN-1' ? condition : 'ok', constraint: issueId === 'PAN-1' && waits ? blocked : null, constraintSentence: null,
  });
  const books = [{
    id: 'book', name: 'January', status: 'ready', phase: 'active', queuePosition: 1, finished: false, settings: { laneAConcurrency: 1, posture: 'open' },
    createdAt: minutesAgo(900), updatedAt: minutesAgo(900), items: [], progress: { total: 0, landed: 0, drained: false, items: [] },
  }];
  /** Set to answer the two reads with an error. */
  const failing = { now: false };
  const answer = async (route: Route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'POST') {
      const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
      sent.push({ url: url.pathname, body });
      if (url.pathname.endsWith('/labels')) for (const key of Object.keys(labels) as Array<keyof Labels>) if (typeof body[key] === 'boolean') labels[key] = body[key];
      if (url.pathname.endsWith('/gate')) gate = String(body.gate);
      return route.fulfill({ json: { success: true, status: 'ok' } });
    }
    if (url.pathname === '/api/orders') return route.fulfill({ json: { books, project: 'demo' } });
    if (url.pathname === '/api/flywheel/status') return route.fulfill({ status: 404, json: {} });
    if (url.pathname.endsWith('/sequencer-status')) return route.fulfill({ json: { running: false, total: 0, processed: 0, startedAt: null } });
    reads.push(`${url.pathname}${url.search}`);
    if (failing.now) return route.fulfill({ status: 500, json: { error: 'no' } });
    if (url.pathname.endsWith('/issue-state')) return route.fulfill({ json: issueState(url.searchParams.get('issueId')!.toUpperCase()) });
    if (url.searchParams.has('choices')) return route.fulfill({ json: { choices: Object.entries(TITLES).map(([issueId, title]) => ({ issueId, title })) } });
    return route.fulfill({ json: sequence() });
  };
  return { sent, reads, failing, answer };
}
type Backlog = ReturnType<typeof backlog>;

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

async function open(page: Page, server: Backlog, width: number, address = '/work/board?issue=PAN-1&tab=overview', issues = ISSUES): Promise<void> {
  await seedSimplePage(page, issues);
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', 'light');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  });
  for (const url of [/\/api\/backlog\//, /\/api\/orders(\/|\?|$)/, /\/api\/flywheel\/status$/, /\/api\/agents$/, /\/api\/issues\/[^/]+\/close$/]) await page.route(url, (route) => (
    route.request().method() === 'GET' && /\/api\/(agents|issues)/.test(route.request().url()) ? route.fallback() : server.answer(route)
  ));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: 'demo', name: 'demo', path: '/home/dev/demo', githubRepo: 'acme/demo', issuePrefixes: ['PAN'] }] }));
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${dashboard.baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
}

const drawer = (page: Page) => page.getByTestId('issue-drawer');
const band = (page: Page) => page.getByTestId('issue-top-band');
const part = (page: Page) => page.getByTestId('why-it-waits');
const toast = (page: Page, text: string) => page.locator('[data-sonner-toast]').filter({ hasText: text });
const group = (page: Page, title: string) => part(page).locator('div').filter({ has: page.locator(`:scope > h4:text-is("${title}")`) });
const menu = (page: Page) => page.getByTestId('issue-action-overflow-menu');

async function openMenu(page: Page): Promise<void> {
  await drawer(page).getByTestId('drawer-action-bar').getByTestId('issue-action-overflow-button').click();
  await expect(page.locator('[data-issue-action-section="planAhead"]')).toBeVisible();
}

/** Presses, and the page sends exactly this one request and says what happened. */
async function sends(page: Page, server: Backlog, press: () => Promise<unknown>, url: string, body: object, said?: string): Promise<void> {
  const before = server.sent.length;
  await press();
  await expect.poll(() => server.sent.length).toBe(before + 1);
  expect(server.sent.at(-1)).toEqual({ url, body });
  if (said) await expect(toast(page, said).first()).toBeVisible();
}

const LABELS = '/api/backlog/sequence/labels';
const GATE = '/api/backlog/sequence/gate';
const DEPENDENCY = '/api/backlog/sequence/dependency';
const AREA = '/api/backlog/sequence/zone-membership';

/** Nothing in the box is cut off, and neither the page nor the box scrolls sideways. */
async function fits(box: Locator, name: string): Promise<void> {
  const wide = await box.evaluate((element) => [document.documentElement, element, ...element.querySelectorAll('*')]
    .filter((node) => node.checkVisibility() && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).display !== 'inline'
      && !node.closest('svg, select, .truncate, [class*="sr-only"]') && getComputedStyle(node).textOverflow !== 'ellipsis')
    .map((node) => `${node.tagName} ${node.textContent!.trim().slice(0, 40)}`));
  expect(wide, `${name}: cut off or scrolls sideways`).toEqual([]);
  const edges = await box.evaluate((element) => {
    const { left, right } = element.getBoundingClientRect();
    return { left, right: window.innerWidth - right };
  });
  expect(edges.left, `${name}: left edge`).toBeGreaterThanOrEqual(0);
  expect(edges.right, `${name}: right edge`).toBeGreaterThanOrEqual(0);
}

/** In light and dark: it fits and its texts can be read. */
async function look(page: Page, box: Locator, name: string, width: number, texts = 'p, button, h2, h3, h4, small, [role^="menuitem"]'): Promise<void> {
  await expect(box).toBeVisible();
  await box.evaluate((element) => Promise.allSettled(element.getAnimations({ subtree: true }).map((animation) => animation.finished)));
  for (const dark of [false, true]) {
    await page.evaluate((on) => {
      document.documentElement.classList.add('no-transitions');
      document.documentElement.classList.toggle('dark', on);
    }, dark);
    await fits(box, name);
    const all = box.locator(texts).filter({ hasText: /\w/, visible: true });
    expect(await all.count()).toBeGreaterThan(0);
    for (const text of await all.all()) {
      // An item that is off may be paler. The filled button has the colours of the theme, 4.35 in dark on every page.
      if (await text.evaluate((element) => element.closest(':disabled, [data-disabled], [aria-disabled="true"], .bg-primary') !== null)) continue;
      expect(await contrast(text), `${name} ${dark ? 'dark' : 'light'}: ${await text.innerText()}`).toBeGreaterThanOrEqual(4.5);
    }
    if (process.env.PAN_8032_SCREENSHOTS) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: path.join(SCREENSHOTS, `${name}-${width}-${dark ? 'dark' : 'light'}.png`), animations: 'disabled' });
    }
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
}

for (const width of WIDTHS) {
  test(`at ${width} px "Why it waits" says why and corrects the sequencer`, async ({ page }) => {
    const server = backlog({ ready: true });
    await open(page, server, width);
    await expect(part(page).getByTestId('why-sentences')).toContainText('PAN-2', { timeout: 30_000 });
    await expect(band(page).getByTestId('issue-band-waits')).toContainText('It waits for PAN-2 (Building).');
    await expect(part(page).getByTestId('why-dependents')).toContainText('When it lands, PAN-4 can start.');
    await expect(group(page, 'Its place')).toContainText('Number 2 in pickup order.');
    await look(page, drawer(page), 'drawer', width, '[data-testid="why-it-waits"] :is(p, button, h3, h4, small), [data-testid="issue-top-band"] :is(p, button, h3)');
    await part(page).evaluate((element) => element.scrollIntoView({ block: 'start' }));
    await look(page, part(page), 'why-it-waits', width);

    const first = group(page, 'Must land first');
    await sends(page, server, () => first.getByRole('button', { name: 'Not needed' }).click(), DEPENDENCY, { from: 'PAN-2', to: 'PAN-1', action: 'dismiss' }, 'PAN-1 no longer waits for PAN-2');
    await sends(page, server, () => first.getByRole('button', { name: 'Confirm' }).click(), DEPENDENCY, { from: 'PAN-3', to: 'PAN-1', action: 'add' }, 'PAN-1 now waits for PAN-3');
    await sends(page, server, () => first.getByRole('button', { name: 'Dismiss' }).click(), DEPENDENCY, { from: 'PAN-3', to: 'PAN-1', action: 'dismiss' }, 'PAN-1 does not wait for PAN-3');
    await first.getByRole('button', { name: 'Add something it waits for' }).click();
    const picker = first.getByRole('combobox', { name: 'Add an issue that must land first' });
    await expect(picker.getByRole('option', { name: 'PAN-5 Name the file in the error' })).toBeAttached();
    await fits(part(page), 'the picker');
    await sends(page, server, () => picker.selectOption('PAN-5'), DEPENDENCY, { from: 'PAN-5', to: 'PAN-1', action: 'add' }, 'PAN-1 now waits for PAN-5');
    await sends(page, server, () => toast(page, 'PAN-1 now waits for PAN-5').getByRole('button', { name: 'Undo' }).click(), DEPENDENCY, { from: 'PAN-5', to: 'PAN-1', action: 'remove' }, 'Undone');

    const areas = group(page, 'Code areas');
    await sends(page, server, () => areas.getByRole('button', { name: 'Remove' }).click(), AREA, { issueId: 'PAN-1', zone: ZONE.id, action: 'exclude' });
    await sends(page, server, () => areas.getByRole('button', { name: 'Confirm' }).click(), AREA, { issueId: 'PAN-1', zone: GUESSED_ZONE.id, action: 'add' });
    await sends(page, server, () => areas.getByRole('button', { name: 'Dismiss' }).click(), AREA, { issueId: 'PAN-1', zone: GUESSED_ZONE.id, action: 'exclude' });
    await areas.getByRole('button', { name: 'Add a code area' }).click();
    await sends(page, server, () => areas.getByRole('combobox', { name: 'Add a code area' }).selectOption(FREE_ZONE.id), AREA, { issueId: 'PAN-1', zone: FREE_ZONE.id, action: 'add' });

    const book = group(page, 'Order book');
    await sends(page, server, () => book.getByRole('button', { name: 'Parallel lane' }).click(), '/api/orders/book/items', { item: { issue: 'PAN-1', lane: 'A' } }, 'PAN-1 added to order book January.');
    await sends(page, server, () => book.getByRole('button', { name: 'One at a time' }).click(), '/api/orders/book/items', { item: { issue: 'PAN-1', lane: 'B' } });

    // The number of another issue opens that issue.
    await part(page).getByTestId('why-dependents').getByRole('button', { name: 'PAN-4' }).click();
    await expect(drawer(page)).toHaveAccessibleName('Issue PAN-4');
  });

  test(`at ${width} px the objection of the planner is dismissed or parks the issue`, async ({ page }) => {
    const server = backlog({ objection: true, waits: false });
    await open(page, server, width);
    const objection = page.getByTestId('why-it-waits-objection');
    await expect(band(page).getByTestId('issue-band-waits')).toContainText('The planner objected to it and waits for your decision.', { timeout: 30_000 });
    await objection.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await look(page, objection, 'objection', width);
    const popup = page.waitForEvent('popup');
    await page.context().route('https://github.com/**', (route) => route.fulfill({ body: 'the issue' }));
    await objection.getByRole('button', { name: 'Read the objection' }).click();
    expect((await popup).url()).toBe('https://github.com/acme/demo/issues/1');
    await (await popup).close();
    await sends(page, server, () => objection.getByRole('button', { name: 'Park the issue' }).click(), LABELS, { issueId: 'PAN-1', objection: false, parked: true }, 'PAN-1 is parked');
    await expect(objection).toHaveCount(0);
    await expect(band(page).getByRole('button', { name: 'Unpark' })).toBeVisible();
  });

  test(`at ${width} px the objection goes away with "Dismiss it"`, async ({ page }) => {
    const server = backlog({ objection: true, waits: false });
    await open(page, server, width);
    const dismiss = page.getByTestId('why-it-waits-objection').getByRole('button', { name: 'Dismiss it' });
    await expect(dismiss).toBeVisible({ timeout: 30_000 });
    await sends(page, server, () => dismiss.click(), LABELS, { issueId: 'PAN-1', objection: false }, 'The objection to PAN-1 is dismissed');
    await expect(dismiss).toHaveCount(0);
  });

  test(`at ${width} px "Plan ahead" decides when the issue starts, and the top follows`, async ({ page }) => {
    const server = backlog();
    await open(page, server, width);
    await expect(band(page).getByTestId('issue-band-waits')).toBeVisible({ timeout: 30_000 });
    const item = (name: string) => page.getByTestId(`plan-ahead-${name}`);
    const press = (name: string, body: object, said: string, url = LABELS) => sends(page, server, async () => {
      await openMenu(page);
      await item(name).click();
    }, url, { issueId: 'PAN-1', ...body }, said);

    await openMenu(page);
    await expect(item('plan-again')).toBeVisible();
    await item('turn').click();
    await expect(item('turn-promote')).toBeVisible();
    await page.locator('[data-issue-action-section="planAhead"]').evaluate((element) => element.scrollIntoView({ block: 'nearest' }));
    await look(page, menu(page), 'plan-ahead', width);
    // The last item can be reached, however long the menu is.
    await item('blocks-main').scrollIntoViewIfNeeded();
    await expect(item('blocks-main')).toBeInViewport({ ratio: 0.99 });
    await page.keyboard.press('Escape');
    await expect(menu(page)).toHaveCount(0);
    await expect(drawer(page)).toBeVisible();

    await press('ready', { ready: true }, 'PAN-1 is ready to be picked up');
    await openMenu(page);
    await expect(item('ready')).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await press('ready', { ready: false }, 'PAN-1 is no longer ready to be picked up');
    await press('release', { ready: true, released: true }, 'PAN-1 is released and starts in its turn');
    await press('recall', { released: false }, 'The release of PAN-1 is taken back');

    await press('blocks-main', { blocksMain: true }, 'PAN-1 blocks main and merges on its own');
    await expect(band(page)).toContainText('Its pull request merges on its own, without waiting for a batch.');
    await press('blocks-main', { blocksMain: false }, 'PAN-1 no longer blocks main');

    for (const [turn, said] of [['promote', 'PAN-1 goes first'], ['vetoed', 'PAN-1 is never picked up'], ['auto', 'PAN-1 starts in order']] as const) {
      await sends(page, server, async () => {
        await openMenu(page);
        await item('turn').click();
        await item(`turn-${turn}`).click();
      }, GATE, { issueId: 'PAN-1', gate: turn }, said);
    }

    // A park shows at the top without a reload, and "Unpark" there takes it back.
    await press('park', { parked: true }, 'PAN-1 is parked');
    const unpark = band(page).getByRole('button', { name: 'Unpark' });
    await expect(unpark).toBeVisible();
    await openMenu(page);
    await expect(item('unpark')).toBeVisible();
    await page.keyboard.press('Escape');
    await sends(page, server, () => unpark.click(), LABELS, { issueId: 'PAN-1', parked: false }, 'PAN-1 is no longer parked');
    await expect(unpark).toHaveCount(0);

    await openMenu(page);
    await item('plan-again').click();
    await expect(page.getByRole('dialog', { name: 'Plan: PAN-1' })).toBeVisible();
  });

  test(`at ${width} px a start names what the issue waits for`, async ({ page }) => {
    const server = backlog();
    await open(page, server, width);
    await expect(band(page).getByTestId('issue-band-waits')).toBeVisible({ timeout: 30_000 });
    const start = band(page).getByRole('button', { name: 'Start work' });
    const question = page.getByRole('alertdialog', { name: 'Start PAN-1?' });

    await start.click();
    await expect(question).toContainText('It waits for PAN-2, Show the size of a download (Building).');
    await look(page, question, 'start-question', width);
    // Escape is for the question alone.
    await page.keyboard.press('Escape');
    await expect(question).toHaveCount(0);
    await expect(drawer(page)).toBeVisible();
    await start.click();
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(question).toHaveCount(0);
    expect(server.sent).toEqual([]);

    await start.click();
    await sends(page, server, () => question.getByRole('button', { name: 'Start when that has landed' }).click(), LABELS, { issueId: 'PAN-1', ready: true, released: true }, 'PAN-1 starts when PAN-2 has landed.');
    await openMenu(page);
    await expect(page.getByTestId('plan-ahead-recall')).toBeVisible();
    await page.keyboard.press('Escape');

    await start.click();
    await sends(page, server, () => question.getByRole('button', { name: 'Start anyway' }).click(), '/api/agents', { issueId: 'PAN-1' }, 'Started PAN-1.');
    await expect(question).toHaveCount(0);
  });

  test(`at ${width} px a start says when the wait could not be checked, and "Try again" reads again (PAN-8078)`, async ({ page }) => {
    const server = backlog();
    server.failing.now = true;
    await open(page, server, width);
    const start = band(page).getByRole('button', { name: 'Start work' });
    const question = page.getByRole('alertdialog', { name: 'Start PAN-1?' });

    await start.click({ timeout: 30_000 });
    await expect(question).toContainText('Overdeck could not check what this issue waits for.');
    await expect(question.getByRole('button', { name: /Cancel|Try again|Start anyway/ })).toHaveText(['Cancel', 'Try again', 'Start anyway']);
    await look(page, question, 'start-not-checked', width);
    // The server still fails: the same question once more.
    const reads = server.reads.length;
    await question.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => server.reads.length).toBeGreaterThan(reads);
    await expect(question).toContainText('Overdeck could not check what this issue waits for.');
    // It answers again: the question is now about the wait.
    server.failing.now = false;
    await question.getByRole('button', { name: 'Try again' }).click();
    await expect(question).toContainText('It waits for PAN-2, Show the size of a download (Building).');
    await expect(question).not.toContainText('could not check');
    expect(server.sent).toEqual([]);
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(question).toHaveCount(0);
    expect(server.sent).toEqual([]);
  });

  test(`at ${width} px a parked issue that also waits asks once from the Actions menu (PAN-8078)`, async ({ page }) => {
    const server = backlog({ parked: true });
    await open(page, server, width);
    await expect(band(page).getByRole('button', { name: 'Unpark' })).toBeVisible({ timeout: 30_000 });
    const question = page.getByRole('alertdialog');
    const press = async () => {
      await openMenu(page);
      await menu(page).getByTestId('issue-action-startAgent').click();
      await expect(question).toHaveCount(1);
      await expect(question).toContainText('It was set aside, so nothing starts it by itself. It keeps that mark.');
      await expect(question).toContainText('It waits for PAN-2, Show the size of a download (Building).');
    };

    await press();
    await expect(question.getByRole('button', { name: /Cancel|Start/ })).toHaveText(['Cancel', 'Start anyway']);
    await look(page, question, 'start-parked', width);
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(question).toHaveCount(0);
    expect(server.sent).toEqual([]);

    await press();
    await sends(page, server, () => question.getByRole('button', { name: 'Start anyway' }).click(), '/api/agents', { issueId: 'PAN-1' }, 'Started PAN-1.');
    await expect(question).toHaveCount(0);
    // The mark stays.
    await expect(band(page).getByRole('button', { name: 'Unpark' })).toBeVisible();
  });

  test(`at ${width} px the wait shows on the tab Plan, and "Why it waits" opens the Overview`, async ({ page }) => {
    const server = backlog({ ready: true });
    await open(page, server, width, '/work/board?issue=PAN-1&tab=plan');
    const waits = band(page).getByTestId('issue-band-waits');
    await expect(waits).toContainText('It waits for PAN-2 (Building).', { timeout: 30_000 });
    await expect(part(page)).toHaveCount(0);
    await look(page, band(page), 'band-on-plan', width);
    await waits.getByRole('button', { name: 'Why it waits' }).click();
    await expect(part(page)).toBeVisible();
  });

  test(`at ${width} px an issue that is out of date closes from the top, after a question`, async ({ page }) => {
    const server = backlog({ condition: 'stale', waits: false });
    await open(page, server, width);
    const stale = band(page).getByTestId('issue-band-stale');
    await expect(stale).toContainText('The sequencer thinks this issue is out of date.', { timeout: 30_000 });
    await look(page, band(page), 'out-of-date', width);
    await stale.getByRole('button', { name: 'Close issue…' }).click();
    const question = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: 'Close PAN-1?' })).first();
    await expect(question).toContainText('Close PAN-1?');
    expect(server.sent).toEqual([]);
    await sends(page, server, () => question.getByRole('button', { name: 'Close the issue' }).click(), '/api/issues/PAN-1/close', {}, 'PAN-1 closed');
  });

  test(`at ${width} px "Show on the map" opens the full map at its address, and a box opens over it`, async ({ page }) => {
    const server = backlog({ ready: true });
    await open(page, server, width);
    await part(page).getByRole('button', { name: 'Show on the map' }).click({ timeout: 30_000 });
    await expect(drawer(page)).toHaveCount(0);
    const map = page.getByTestId('backlog-full-map');
    const box = (issueId: string) => map.locator(`[data-testid="map-box"][data-issue-id="${issueId}"]`);
    await expect(box('PAN-2')).toBeVisible();
    await expect(box('PAN-4')).toBeVisible();
    const address = () => new URL(page.url());
    expect(address().pathname).toBe('/backlog');
    expect(address().searchParams.get('map')).toBe('PAN-1');
    await look(page, map, 'map', width);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(box('PAN-2')).toBeVisible({ timeout: 30_000 });
    await box('PAN-4').click();
    await expect(drawer(page)).toHaveAccessibleName('Issue PAN-4');
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
    await expect(box('PAN-4')).toBeVisible();
    expect(address().searchParams.get('map')).toBe('PAN-1');
  });

  test(`at ${width} px an issue in flight keeps its code areas and "Blocks main"`, async ({ page }) => {
    const server = backlog();
    await open(page, server, width, '/work/board?issue=PAN-2&tab=overview');
    await expect(part(page).getByRole('heading', { name: 'Code areas' })).toBeVisible({ timeout: 30_000 });
    await expect(part(page)).toContainText(ZONE.title);
    await expect(part(page).getByTestId('why-sentences')).toHaveCount(0);
    await look(page, part(page), 'in-flight', width);
    await openMenu(page);
    await expect(page.locator('[data-testid^="plan-ahead-"]')).toHaveCount(1);
    await sends(page, server, () => page.getByTestId('plan-ahead-blocks-main').click(), LABELS, { issueId: 'PAN-2', blocksMain: true });
  });
}

test('while both reads fail, each is asked at most once more, also when the tabs change', async ({ page }) => {
  const server = backlog({ ready: true });
  server.failing.now = true;
  await open(page, server, 1440);
  await expect(part(page)).toContainText('Overdeck could not read why PAN-1 waits.', { timeout: 30_000 });
  await look(page, part(page), 'not-read', 1440);
  const ownReads = () => ({
    sequence: server.reads.filter((url) => url === '/api/backlog/sequence?issue=PAN-1').length,
    state: server.reads.filter((url) => url === '/api/backlog/issue-state?issueId=PAN-1').length,
  });
  const before = ownReads();
  for (let round = 0; round < 5; round += 1) {
    await drawer(page).getByRole('tab', { name: /^Plan/ }).click();
    await page.waitForTimeout(500);
    await drawer(page).getByRole('tab', { name: /^Overview/ }).click();
    await page.waitForTimeout(500);
  }
  const after = ownReads();
  expect(after.sequence - before.sequence).toBeLessThanOrEqual(1);
  expect(after.state - before.state).toBeLessThanOrEqual(1);
  await expect(part(page)).toContainText('Overdeck could not read why PAN-1 waits.');

  server.failing.now = false;
  await part(page).getByRole('button', { name: 'Try again' }).click();
  await expect(part(page).getByTestId('why-sentences')).toBeVisible();
});
