/**
 * PAN-8027: a click on an issue opens the drawer over the page, in each place that shows an issue, and Escape or Back
 * brings back the page as it was: the same address, scroll position, filter and elements. With Ctrl or the middle button
 * the same click opens the address of the issue in a new tab (PAN-8072). Then the search window,
 * "Full page", the address of an issue from outside, and the action menu over the Board.
 *
 * On an isolated dashboard with a seeded store, each test in its own browser context. `npm run build` first. With
 * PAN_8027_SCREENSHOTS=1 the pictures of the drawer over each page are written to docs/screenshots/pan-8027/.
 */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { devices, expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pressOrb, stopAurora } from './fixtures/god-view.js';
import { isGet, nextResponse } from './fixtures/next-response.js';
import { ASKED, ASKED_REQUEST, CONVERSATION, EPIC, FLYWHEEL_CARD, FLYWHEEL_SHIPPED, flywheelRequest, flywheelStatusAsking, seedIssuePlaces, titleOf, usageHome } from './fixtures/issue-places.js';

test.setTimeout(120_000);
// One dashboard per worker; the tests share nothing.
test.describe.configure({ mode: 'parallel' });

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8027');

let dashboard: IsolatedDashboard;
let usage: ReturnType<typeof usageHome>;
test.beforeAll(async () => {
  usage = usageHome();
  dashboard = await startIsolatedDashboard({ env: usage.env });
});
test.afterAll(async () => {
  await dashboard?.stop();
  if (usage) rmSync(usage.scratch, { recursive: true, force: true });
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const drawer = (page: Page) => page.getByTestId('issue-drawer');
const hoverCard = (page: Page) => page.locator('[data-component="issue-peek"]');
const pathOf = (page: Page) => { const url = new URL(page.url()); return url.pathname + url.search; };

interface Place {
  /** Also the name of the picture. */
  name: string;
  path: string;
  issue: string;
  target: (page: Page, width: Width) => Locator;
  /** Before each click: opens the panel or sets the filter that the issue is found with. */
  before?: (page: Page) => Promise<void>;
  /** The page is short, or the list is in a panel that closes, so nothing has to be scrolled. */
  short?: true;
  /** Only in a wide window: the left column is an overlay in a narrow one, the Loop shows one column, and the table of finished agents has no room for its first column. */
  wide?: true;
  leftColumn?: true;
  mode?: 'simple';
  /** The place has no hover card. */
  noCard?: true;
  /** Why the place has no link to `/issues/<ID>` that opens in a new tab (PAN-8072). */
  noLink?: string;
  /** What to do in the place of a click on the target. */
  press?: (page: Page) => Promise<void>;
}

const filter = (label: string | RegExp, text: string) => async (page: Page) => { await page.getByPlaceholder(label).fill(text); };
const main = (page: Page) => page.locator('main');

const askedCard = (page: Page) => page.getByTestId('flywheel-needs-you-item').filter({ hasText: ASKED.title });
const BACKLOG = '/backlog?project=overdeck';
const backlogRow = (page: Page, issue: string) => page.locator(`[data-testid="backlog-row"][data-issue-id="${issue}"]`);
const laneRow = (page: Page, issue: string) => page.getByTestId('pipeline-lanes').getByTestId('pipeline-row').filter({ hasText: issue });
const forecastBlock = (page: Page, issue: string) => page.locator(`[data-testid="forecast-box"][data-issue-id="${issue}"]`);
const openForecast = async (page: Page) => { await page.getByRole('button', { name: 'Forecast', exact: true }).click(); };

const newsRow = (page: Page, issue: string) => page.locator(`.god-view [data-issue="${issue}"]`);
const agentLine = (page: Page) => page.locator('[data-component="directory-issue-line"]');
const pickAgent = async (page: Page) => { if (!await agentLine(page).isVisible()) await page.locator('[data-component="directory-row"][data-entry-id="agent-pan-101"]').click(); };

const searchField = (page: Page) => page.getByPlaceholder('Search Overdeck');
/** Opens a window or menu with a key or a click, unless it is open. */
const unlessOpen = (surface: (page: Page) => Locator, how: (page: Page) => Promise<void>) => async (page: Page) => { if (!await surface(page).isVisible()) await how(page); };
const TRACKER_LINK = 'a link of a text to the tracker page (PAN-8088)';

const PLACES: Place[] = [
  { name: 'left-column-issues', path: '/command-deck/overdeck', issue: 'PAN-125', leftColumn: true, wide: true, target: (page) => page.getByTestId('left-issues').getByText('PAN-125', { exact: true }).first() },
  { name: 'left-column-workspaces', path: '/resources', issue: 'PAN-103', leftColumn: true, wide: true, short: true, target: (page) => page.getByTestId('sidebar-ticket-workspace-ws-pan-103') },
  { name: 'workspaces', path: '/workspaces', issue: 'PAN-120', before: filter('Filter by key, title or project', 'e'), target: (page) => page.locator('[data-testid="ticket-workspaces-row-ws-pan-120"] td:nth-child(2) a, [data-testid="ticket-workspaces-card-ws-pan-120"]').filter({ visible: true }) },
  { name: 'home-simple', path: '/', issue: 'PAN-106', mode: 'simple', target: (page) => main(page).getByText(titleOf('PAN-106')).first() },
  { name: 'home-advanced', path: '/', issue: 'PAN-106', target: (page) => main(page).getByText(titleOf('PAN-106')).first() },
  {
    name: 'project-home-changes', path: '/command-deck/overdeck', issue: 'PAN-113',
    // A narrow list hides the number, so the row itself is pressed there.
    target: (page, width) => {
      const row = page.locator('[data-testid="recent-change-row"]').filter({ hasText: 'PAN-113' }).first();
      return width === 390 ? row : row.getByRole('link', { name: 'PAN-113', exact: true });
    },
  },
  { name: 'project-home-lane', path: '/command-deck/overdeck', issue: 'PAN-102', short: true, target: (page) => page.getByTestId('project-home').locator('[data-testid="pipeline-row"][data-issue-id="PAN-102"]').getByText(titleOf('PAN-102')) },
  { name: 'project-home-needs-you', path: '/command-deck/overdeck', issue: 'PAN-105', short: true, target: (page) => page.getByTestId('project-home').getByTestId('needs-you-row').filter({ hasText: 'PAN-105' }).getByRole('link', { name: titleOf('PAN-105') }) },
  {
    name: 'needs-you-panel', path: '/orders?project=overdeck', issue: 'PAN-105', short: true,
    before: unlessOpen((page) => page.getByTestId('needs-you-panel'), (page) => page.getByTestId('flywheel-needs-you-indicator').click()),
    target: (page) => page.getByTestId('needs-you-panel').getByTestId('needs-you-row').filter({ hasText: titleOf('PAN-105') }),
  },
  {
    name: 'loop-issues', path: '/work/loop', issue: 'PAN-120', wide: true,
    target: (page) => page.getByTestId('loop-col-0').locator('[data-group="todo"][data-issue="PAN-120"]').getByRole('link', { name: titleOf('PAN-120'), exact: true }),
  },
  { name: 'loop-queue', path: '/work/loop', issue: 'PAN-105', wide: true, short: true, target: (page) => page.getByTestId('loop-col-1').getByTestId('loop-queue-row').getByRole('link', { name: titleOf('PAN-105') }) },
  { name: 'loop-pull-requests', path: '/work/loop', issue: 'PAN-102', wide: true, short: true, target: (page) => page.getByTestId('loop-col-2').getByRole('link', { name: titleOf('PAN-102') }) },
  { name: 'resources-held', path: '/resources', issue: 'PAN-112', before: filter('Filter resources', 'pan-1'), target: (page) => main(page).getByRole('link', { name: 'PAN-112', exact: true }) },
  { name: 'resources-paid', path: '/resources', issue: 'PAN-102', short: true, target: (page) => main(page).getByRole('region', { name: "What you're paying for" }).getByRole('link', { name: 'PAN-102', exact: true }) },
  {
    name: 'resources-finished', path: '/resources', issue: 'PAN-135', wide: true,
    before: async (page) => {
      const toggle = page.getByRole('group', { name: 'Finished' }).getByRole('button').first();
      if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    },
    target: (page) => page.getByRole('group', { name: 'Finished' }).getByRole('link', { name: 'PAN-135', exact: true }),
  },
  { name: 'resources-stack', path: '/resources', issue: 'PAN-103', target: (page) => page.getByTestId('stack-card').getByRole('link', { name: titleOf('PAN-103') }) },
  { name: 'usage-breakdown', path: '/usage?metric=cost&breakdown=issue', issue: 'PAN-101', target: (page) => page.getByTestId('breakdown-issue-PAN-101').getByRole('link', { name: 'PAN-101', exact: true }) },
  { name: 'usage-reservations', path: '/usage?metric=cost', issue: 'PAN-104', target: (page) => page.getByTestId('usage-budget-reservations').getByRole('link', { name: 'PAN-104', exact: true }) },
  { name: 'usage-sessions', path: '/usage?metric=cost', issue: 'PAN-102', target: (page) => page.getByTitle('Open PAN-102').first() },
  { name: 'usage-limits', path: '/usage?metric=limits', issue: 'PAN-101', short: true, target: (page) => page.getByTestId('limits-section-claude').getByRole('link', { name: 'PAN-101', exact: true }).first() },
  { name: 'epic', path: `/epics/${EPIC.toLowerCase()}`, issue: 'PAN-118', target: (page) => page.getByTestId('epic-row-PAN-118').getByText(titleOf('PAN-118')).first() },
  { name: 'work-merge', path: '/work/merge', issue: 'PAN-103', short: true, target: (page) => page.getByTestId('merge-row-PAN-103').getByRole('link', { name: titleOf('PAN-103') }) },
  { name: 'work-merge-blocked', path: '/work/merge', issue: 'PAN-104', short: true, target: (page) => page.getByTestId('merge-blocked-PAN-104').getByRole('link', { name: titleOf('PAN-104') }) },
  { name: 'merge-policy-number', path: '/work/merge', issue: 'PAN-102', short: true, target: (page) => page.getByRole('region', { name: 'Merge policy' }).getByRole('link', { name: 'PAN-102', exact: true }) },
  {
    name: 'merge-train', path: '/work/merge', issue: 'PAN-103', short: true,
    target: (page) => page.getByTestId('train-car-PAN-103').getByRole('link', { name: titleOf('PAN-103') }),
  },
  // The chip of a batch that no longer goes on opens the issue at once; the one of a live batch opens its menu.
  { name: 'merge-batch', path: '/work/merge', issue: 'PAN-102', short: true, noCard: true, target: (page) => page.getByTestId('batch-member-PAN-102') },
  {
    name: 'agents-menu', path: '/backlog/orders?project=overdeck', issue: 'PAN-101', short: true, noCard: true,
    before: unlessOpen((page) => page.getByTestId('agents-menu'), (page) => page.getByTestId('agents-menu-trigger').click()),
    target: (page) => page.getByTestId('agents-menu-row').getByText(titleOf('PAN-101')),
  },
  {
    name: 'search-window', path: '/resources', issue: 'PAN-118', short: true, noCard: true,
    before: async (page) => { await unlessOpen(searchField, (at) => at.keyboard.press('ControlOrMeta+K'))(page); await searchField(page).fill('PAN-118'); },
    target: (page) => page.getByRole('option').filter({ hasText: 'PAN-118' }).getByText(titleOf('PAN-118')),
  },
  {
    name: 'to-approve', path: '/backlog/orders?project=overdeck', issue: 'PAN-106', short: true,
    before: async (page) => { if (!await page.getByTestId('to-approve-card').isVisible()) await page.getByTestId('to-approve-indicator').click(); },
    target: (page) => page.getByTestId('to-approve-card').getByRole('link', { name: /PAN-106/ }).first(),
  },
  { name: 'flywheel-lane', path: '/work/list?show=flywheel', issue: FLYWHEEL_CARD, short: true, target: (page) => page.getByTestId(`flywheel-title-${FLYWHEEL_CARD}`) },
  { name: 'flywheel-shipped-card', path: '/work/list?show=flywheel', issue: FLYWHEEL_SHIPPED, target: (page) => page.getByTestId('flywheel-lane-deploy').getByRole('link', { name: FLYWHEEL_SHIPPED, exact: true }) },
  { name: 'flywheel-shipped-today', path: '/flywheel', issue: FLYWHEEL_SHIPPED, target: (page) => page.getByTestId('flywheel-shipped-today').getByRole('link', { name: FLYWHEEL_SHIPPED, exact: true }).first() },
  { name: 'activity', path: '/activity', issue: 'PAN-120', target: (page) => page.getByTestId('activity-feed-tab').getByText(titleOf('PAN-120')).first() },
  {
    // The List draws only the rows near the window, so it is scrolled until the row is there.
    name: 'list', path: '/work/list', issue: 'PAN-128',
    before: (page) => page.locator('[data-component="pipeline-view"] .overflow-auto').last().evaluate((box, issue) => { if (!box.textContent?.includes(issue)) box.scrollBy(0, 300); }, 'PAN-128'),
    target: (page) => main(page).getByText('PAN-128', { exact: true }).first(),
  },
  { name: 'board', path: '/work/board', issue: 'PAN-106', target: (page) => page.getByTestId('issue-card-PAN-106').getByText(titleOf('PAN-106')).first() },
  { name: 'board-strip-title', path: '/work/board', issue: 'PAN-106', short: true, target: (page) => page.getByTestId('needs-you-strip-ready-to-start').getByTestId('board-strip-title').filter({ hasText: titleOf('PAN-106') }) },
  { name: 'order-book', path: '/backlog/orders?project=overdeck', issue: 'PAN-120', target: (page) => page.locator('[data-issue="PAN-120"]').getByRole('link', { name: 'PAN-120', exact: true }) },
  { name: 'backlog-row', path: BACKLOG, issue: 'PAN-128', noCard: true, target: (page) => backlogRow(page, 'PAN-128').getByText(titleOf('PAN-128')) },
  { name: 'backlog-lane-row', path: BACKLOG, issue: 'PAN-102', short: true, noCard: true, target: (page) => laneRow(page, 'PAN-102').getByText(titleOf('PAN-102')) },
  { name: 'backlog-forecast', path: BACKLOG, issue: 'PAN-128', short: true, noCard: true, before: openForecast, target: (page) => forecastBlock(page, 'PAN-128').getByText(titleOf('PAN-128')) },
  { name: 'backlog-map', path: `${BACKLOG}&map=PAN-128`, issue: 'PAN-128', short: true, noCard: true, target: (page) => page.locator('[data-testid="map-box"][data-issue-id="PAN-128"]').getByText(titleOf('PAN-128')) },
  { name: 'god-view-orb', path: '/god-view', issue: 'PAN-101', short: true, noCard: true, noLink: 'a picture on a canvas', wide: true, target: (page) => page.getByTestId('confluence-river-canvas'), press: (page) => pressOrb(page, 'PAN-101') },
  { name: 'god-view-feed', path: '/god-view', issue: 'PAN-120', short: true, noCard: true, wide: true, target: (page) => newsRow(page, 'PAN-120').getByText(titleOf('PAN-120')) },
  { name: 'agents-line', path: '/agents?view=history', issue: 'PAN-101', short: true, noCard: true, before: pickAgent, target: (page) => agentLine(page).getByRole('link', { name: titleOf('PAN-101') }) },
  { name: 'conversation', path: `/conv/${CONVERSATION.id}`, issue: 'PAN-106', noCard: true, target: (page) => main(page).getByRole('link', { name: 'PAN-106', exact: true }) },
  { name: 'conversation-code', path: `/conv/${CONVERSATION.id}`, issue: 'PAN-111', noCard: true, target: (page) => main(page).getByRole('link', { name: 'PAN-111', exact: true }) },
  // PAN-8088: links to the tracker page of an own issue.
  { name: 'flywheel-request-title', path: '/flywheel', issue: ASKED.issue, noLink: TRACKER_LINK, target: (page) => askedCard(page).getByTestId('flywheel-needs-you-link') },
  { name: 'flywheel-request-number', path: '/flywheel', issue: ASKED.issue, noCard: true, noLink: TRACKER_LINK, target: (page) => askedCard(page).getByTestId('flywheel-request-text').getByRole('link', { name: ASKED.issue }) },
  { name: 'conversation-tracker-link', path: `/conv/${CONVERSATION.id}`, issue: 'PAN-112', noCard: true, noLink: TRACKER_LINK, target: (page) => main(page).getByRole('link', { name: 'PAN-112', exact: true }) },
];

const WINDOWS = { 1440: { width: 1440, height: 900 }, 390: { width: 390, height: 844 } } as const;
type Width = keyof typeof WINDOWS;

/** Marks each scrolled element and each field behind the drawer, and returns how they are. */
const remember = (page: Page) => page.evaluate(() => {
  document.querySelectorAll('[data-walk]').forEach((element) => element.removeAttribute('data-walk'));
  const scrolled = [...document.querySelectorAll('*')].filter((element) => element.scrollTop > 0 && !element.closest('[role="dialog"]'));
  const fields = [...document.querySelectorAll('input')].filter((field) => field.value && !field.closest('[role="dialog"]'));
  // The first element of the page itself, so that a page which mounts again is found also when nothing is scrolled.
  const page = document.querySelector('main')?.querySelector('[data-testid], section, h1, h2, h3');
  return [...new Set([...scrolled, ...fields, ...(page ? [page] : [])])].map((element, index) => {
    element.setAttribute('data-walk', String(index));
    return { mark: String(index), top: element.scrollTop, value: element instanceof HTMLInputElement ? element.value : null };
  });
});
const asBefore = (page: Page, marks: Awaited<ReturnType<typeof remember>>) => page.evaluate((all) => all.map(({ mark }) => {
  const element = document.querySelector(`[data-walk="${mark}"]`);
  return element && { mark, top: element.scrollTop, value: element instanceof HTMLInputElement ? element.value : null };
}), marks);

/** With `/ws/rpc` closed "Needs you" waits 5 s for the agents; until then rows still come and move the page. */
async function settled(page: Page): Promise<void> {
  await expect(page.getByTestId('flywheel-needs-you-indicator')).not.toHaveAccessibleName(/^Still reading/, { timeout: 30_000 });
  let before = -1;
  await expect.poll(async () => {
    const last = before;
    before = await page.evaluate(() => document.querySelectorAll('main *').length);
    return before === last;
  }, { intervals: [300] }).toBe(true);
}

async function open(page: Page, place: Pick<Place, 'path' | 'mode' | 'leftColumn'> & { liveTab?: boolean }, width: Width): Promise<void> {
  await seedIssuePlaces(page, { ...place, backlog: place.path.startsWith('/backlog'), ...(place.path.includes('limits') ? { planUsage: usage.planUsage } : {}) });
  await page.setViewportSize(WINDOWS[width]);
  await page.goto(`${dashboard.baseUrl}${place.path}`, { waitUntil: 'domcontentloaded' });
  if (place.path === '/god-view') await stopAurora(page);
}

/** The card is whole: at each corner the card itself is on top, so no box around the row cuts it off. */
async function cardIsWhole(card: Locator): Promise<void> {
  await expect.poll(() => card.evaluate((element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return ([[left + 20, top + 6], [right - 20, top + 6], [left + 20, bottom - 6], [right - 20, bottom - 6]] as const)
      .filter(([x, y]) => !element.contains(document.elementFromPoint(x, y))).length;
  }), { message: 'corners of the hover card that are covered or cut off' }).toBe(0);
}

/** What a click with Ctrl and a click with the middle button have in common: a new tab, and nothing in this window (PAN-8072). */
const NEW_TAB = [{ modifiers: ['ControlOrMeta'] }, { button: 'middle' }] as const;

/** Answers the page of an issue with an empty document, so that no second dashboard loads. The API is left alone. */
const emptyIssuePages = (page: Page) => page.context().route((url) => url.pathname.startsWith('/issues/'), (route) => route.fulfill({ contentType: 'text/html', body: '' }));

async function opensTab(page: Page, target: Locator, issue: string, how: (typeof NEW_TAB)[number], address = `/issues/${issue}`): Promise<void> {
  const behind = pathOf(page);
  const opened = page.context().waitForEvent('page');
  await target.click({ ...how, modifiers: 'modifiers' in how ? [...how.modifiers] : [] });
  const tab = await opened;
  await expect.poll(() => pathOf(tab)).toBe(address);
  await tab.close();
  await expect(drawer(page)).toHaveCount(0);
  expect(pathOf(page), 'the page behind stays').toBe(behind);
}

for (const width of [1440, 390] as const) {
  for (const place of PLACES) {
    if (place.wide && width === 390) continue;
    test(`${place.name} at ${width} px: a click opens the drawer, Escape and Back return`, async ({ page }) => {
      await emptyIssuePages(page);
      await open(page, place, width);
      for (const leave of ['Escape', 'Back'] as const) {
        const target = place.target(page, width);
        if (leave === 'Escape' || place.short) {
          if (place.name === 'loop-issues' || place.name === 'god-view-feed') {
            await expect(target).toBeVisible({ timeout: 25_000 });
          } else {
            await expect(async () => { await place.before?.(page); await expect(target).toBeVisible({ timeout: 2_000 }); }).toPass({ timeout: 25_000 });
          }
        }
        if (leave === 'Escape') await settled(page);
        await target.evaluate((element) => element.scrollIntoView({ block: 'center' }));
        const address = pathOf(page);
        const marks = await remember(page);
        if (!place.short && width === 1440) expect(marks.some(({ top }) => top > 0), 'the page is scrolled').toBe(true);

        if (leave === 'Escape' && width === 1440 && !place.noCard) {
          await page.mouse.move(0, 0);
          await target.hover();
          await expect(hoverCard(page)).toBeVisible();
          await expect(hoverCard(page)).toContainText(place.issue);
          await cardIsWhole(hoverCard(page));
          await picture(page, `${place.name}-hover`);
        }
        if (leave === 'Escape' && width === 1440 && !place.noLink) {
          // The link is the target or the next one around it.
          await expect(target.locator('xpath=ancestor-or-self::a[1]')).toHaveAttribute('href', `/issues/${place.issue}`);
          for (const how of NEW_TAB) {
            if (place.short) await place.before?.(page);
            await opensTab(page, target, place.issue, how);
          }
        }
        await (place.press ? place.press(page) : target.click());
        await expect(drawer(page)).toBeVisible();
        await expect(drawer(page)).toHaveAccessibleName(`Issue ${place.issue}`);
        await expect(hoverCard(page)).toHaveCount(0);
        expect(new URL(page.url()).pathname, 'the page behind stays').toBe(new URL(address, page.url()).pathname);
        expect(new URL(page.url()).searchParams.get('issue')).toBe(place.issue);
        if (leave === 'Escape') await picture(page, `${place.name}-${width}`);

        if (leave === 'Escape') await page.keyboard.press('Escape');
        else await page.goBack();
        await expect(drawer(page)).toHaveCount(0);
        expect(pathOf(page), `after ${leave}`).toBe(address);
        expect(await asBefore(page, marks), `scroll, filter and elements after ${leave}`).toEqual(marks);
      }
    });
  }
}

test('God View: the aurora draws nothing while a click is timed', async ({ page }) => {
  await page.addInitScript(() => {
    const counted = window as unknown as { __auroraDraws: number };
    counted.__auroraDraws = 0;
    const draw = WebGLRenderingContext.prototype.drawArrays;
    WebGLRenderingContext.prototype.drawArrays = function (...args) {
      if (!this.isContextLost()) counted.__auroraDraws++;
      draw.apply(this, args);
    };
  });
  await open(page, { path: '/god-view' }, 1440);
  // God View is up, so an aurora that was not stopped draws from here on.
  await expect(newsRow(page, 'PAN-120')).toBeVisible({ timeout: 25_000 });
  const [before, after] = await page.evaluate(async () => {
    const counted = window as unknown as { __auroraDraws: number };
    const first = counted.__auroraDraws;
    for (let frame = 0; frame < 10; frame++) await new Promise((done) => requestAnimationFrame(done));
    return [first, counted.__auroraDraws];
  });
  expect(after, 'draw calls of the aurora in ten frames').toBe(before);
});

test('a feed update during a press opens the original issue', async ({ page }) => {
  await page.clock.install();
  const activity = isGet('/api/activity');
  const first = nextResponse(page, activity);
  await open(page, { path: '/god-view' }, 1440);
  const news = await (await first).json();
  const row = newsRow(page, 'PAN-120');
  const title = row.getByText(titleOf('PAN-120'));
  await expect(title).toBeVisible({ timeout: 25_000 });
  await settled(page);

  const latest = { ...news[0], id: 'newest', timestamp: new Date().toISOString(), issueId: 'PAN-103', message: 'Review started' };
  await page.route('**/api/activity?*', (route) => activity(route.request()) ? route.fulfill({ json: [latest, ...news] }) : route.fallback());
  await title.hover();
  const pressed = await row.elementHandle();
  const point = await title.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  await page.mouse.down();
  const refresh = nextResponse(page, activity, async (response) => (await response.json())[0]?.id === latest.id);
  await page.clock.fastForward(31_000);
  await refresh;
  // Let the query notify React and paint the result before checking the original hit point.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await pressed.evaluate((element, { x, y }) => element.isConnected && element.contains(document.elementFromPoint(x, y)), point)).toBe(true);
  await expect(drawer(page)).toHaveCount(0);
  await page.mouse.up();
  await expect(drawer(page)).toHaveAccessibleName('Issue PAN-120');
  expect(pathOf(page)).toBe('/god-view?issue=PAN-120');
  await expect(page.locator('.god-view [data-issue]').first()).toContainText(latest.message);
});

async function picture(page: Page, name: string): Promise<void> {
  if (!process.env.PAN_8027_SCREENSHOTS) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(PICTURES, `${name}.png`), animations: 'disabled' });
}

test('the search window opens a result over the page that is on screen', async ({ page }) => {
  await open(page, { path: '/resources' }, 1440);
  await expect(page.getByPlaceholder('Filter resources')).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('ControlOrMeta+K');
  await searchField(page).fill('PAN-118');
  await page.getByRole('option', { name: /PAN-118/ }).first().click();
  await expect(drawer(page)).toHaveAccessibleName('Issue PAN-118');
  expect(new URL(page.url()).pathname).toBe('/resources');
  await picture(page, 'search-1440');
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
  expect(pathOf(page)).toBe('/resources');
});

test('the search window: after a Ctrl click the field keeps the focus, and Enter opens the selected result', async ({ page }) => {
  await emptyIssuePages(page);
  await open(page, { path: '/resources' }, 1440);
  await expect(page.getByPlaceholder('Filter resources')).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('/');
  await searchField(page).fill('PAN-11');
  // All shows the first three only.
  await page.getByRole('dialog', { name: 'Search' }).getByRole('button', { name: 'Issues', exact: true }).click();
  const result = (issue: string) => page.getByRole('option').filter({ hasText: titleOf(issue) }).first();
  for (const how of NEW_TAB) {
    await opensTab(page, result('PAN-118').getByText(titleOf('PAN-118')), 'PAN-118', how);
    await expect(searchField(page)).toBeFocused();
  }
  await result('PAN-117').hover();
  await expect(result('PAN-117')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(drawer(page)).toHaveAccessibleName('Issue PAN-117');
});

/** Rows in which the number and the title are two links, or in which only a link of the row opens the issue. */
const ROWS: { name: string; path: string; mode?: 'simple'; issue: string; row: (page: Page) => Locator; /** The number is a part of the title. */ oneLink?: true }[] = [
  { name: 'project home, Needs you', path: '/command-deck/overdeck', issue: 'PAN-105', row: (page) => page.getByTestId('project-home').getByTestId('needs-you-row') },
  { name: 'Loop, Queue', path: '/work/loop', issue: 'PAN-105', row: (page) => page.getByTestId('loop-queue-row') },
  { name: 'Loop, Issues', path: '/work/loop', issue: 'PAN-105', row: (page) => page.getByTestId('loop-issue-row') },
  { name: 'Loop, PRs', path: '/work/loop', issue: 'PAN-102', row: (page) => page.getByTestId('loop-col-2').locator('[data-row-key]') },
  { name: 'merge train in Work, Merge', path: '/work/merge', issue: 'PAN-103', row: (page) => page.getByTestId('train-car-PAN-103') },
  { name: 'merge train on Flywheel', path: '/flywheel', issue: 'PAN-103', row: (page) => page.getByTestId('train-car-PAN-103') },
  { name: 'Merge policy', path: '/work/merge', issue: 'PAN-102', row: (page) => page.getByRole('region', { name: 'Merge policy' }).getByRole('listitem') },
  { name: 'Board strip, waiting', path: '/work/board', issue: 'PAN-105', oneLink: true, row: (page) => page.getByTestId('needs-you-strip-row') },
  { name: 'Board strip, planned', path: '/work/board', issue: 'PAN-106', row: (page) => page.locator('[data-needs-you="PAN-106"]') },
  { name: 'Resources, held', path: '/resources', issue: 'PAN-112', row: (page) => page.locator('[data-row-id="issue:PAN-112"]') },
  { name: 'Home, Simple', path: '/', mode: 'simple', issue: 'PAN-105', row: (page) => page.getByTestId('simple-needs-you-card') },
  { name: 'Home, Advanced', path: '/', issue: 'PAN-105', row: (page) => page.getByTestId('advanced-needs-you-row') },
];
for (const { name, path: address, mode, issue, row, oneLink } of ROWS) {
  test(`${name}: the number and the title open the drawer, and a new tab with Ctrl`, async ({ page }) => {
    await emptyIssuePages(page);
    await open(page, { path: address, ...(mode ? { mode } : {}) }, 1440);
    if (issue === 'PAN-112') await page.getByPlaceholder('Filter resources').fill('pan-112', { timeout: 30_000 });
    const one = row(page).filter({ hasText: titleOf(issue) }).first();
    await expect(one).toBeVisible({ timeout: 30_000 });
    await settled(page);
    for (const link of [...(oneLink ? [] : [one.getByRole('link', { name: issue, exact: true })]), one.getByRole('link', { name: titleOf(issue) }).last()]) {
      await opensTab(page, link, issue, NEW_TAB[0]);
      await link.click();
      await expect(drawer(page)).toHaveAccessibleName(`Issue ${issue}`);
      await page.keyboard.press('Escape');
      await expect(drawer(page)).toHaveCount(0);
    }
    expect(pathOf(page)).toBe(address);
  });
}

for (const [name, issue, row, before] of [
  ['a row of the Backlog', 'PAN-112', backlogRow], ['a lane row of the Backlog', 'PAN-102', laneRow], ['a block of the Forecast', 'PAN-112', forecastBlock, openForecast],
] as const) {
  test(`${name}: the number and the title open the drawer`, async ({ page }) => {
    await open(page, { path: BACKLOG }, 1440);
    await expect(backlogRow(page, 'PAN-112')).toBeVisible({ timeout: 30_000 });
    await before?.(page);
    await settled(page);
    for (const text of [issue, titleOf(issue)]) {
      await row(page, issue).getByText(text, { exact: text === issue }).click();
      await expect(drawer(page)).toHaveAccessibleName(`Issue ${issue}`);
      await page.keyboard.press('Escape');
      await expect(drawer(page)).toHaveCount(0);
      // The Forecast has an address of its own (PAN-8038), and closing the drawer returns to it.
      expect(pathOf(page)).toBe(before === openForecast ? `${BACKLOG}&view=forecast` : BACKLOG);
    }
  });
}

for (const [name, path_, row, leftColumn] of [
  ['the left column', '/command-deck/overdeck', (page: Page) => page.getByTestId('left-issues').locator('[data-component="feature-item"][data-issue-id="PAN-125"]'), true],
  ['the List', '/work/list', (page: Page) => main(page).locator('[data-issue-id="PAN-106"]').filter({ hasText: titleOf('PAN-106') })],
  ['the Board', '/work/board', (page: Page) => page.getByTestId('issue-card-PAN-106')],
  ['the Backlog', BACKLOG, (page: Page) => backlogRow(page, 'PAN-112')],
] as const) {
  test(`${name}: a right click on the number leaves the menu to the browser, and one on the title opens the menu of the row`, async ({ page }) => {
    await open(page, { path: path_, leftColumn }, 1440);
    const one = row(page).first();
    await expect(one).toBeVisible({ timeout: 30_000 });
    await settled(page);
    await page.evaluate(() => window.addEventListener('contextmenu', (event) => {
      // Read after the page had the event: a listener at the end would miss one that is stopped.
      setTimeout(() => { document.body.dataset.menuOf = event.defaultPrevented ? 'the row' : 'the browser'; });
    }, true));
    const issue = leftColumn ? 'PAN-125' : path_ === BACKLOG ? 'PAN-112' : 'PAN-106';
    await one.getByText(issue, { exact: true }).first().click({ button: 'right' });
    await expect(page.locator('body')).toHaveAttribute('data-menu-of', 'the browser');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await one.getByText(titleOf(issue)).first().click({ button: 'right' });
    await expect(page.locator('body')).toHaveAttribute('data-menu-of', 'the row');
    await expect(page.getByRole('menu').first()).toBeVisible();
    await expect(drawer(page)).toHaveCount(0);
  });
}

test('a card of the Board that is dragged by its title and dropped where it began opens nothing', async ({ page, context }) => {
  await open(page, { path: '/work/board' }, 1440);
  const title = page.getByTestId('issue-card-PAN-106').getByText(titleOf('PAN-106'));
  await expect(title).toBeVisible({ timeout: 30_000 });
  await settled(page);
  await title.scrollIntoViewIfNeeded();
  const box = (await title.boundingBox())!;
  const [x, y] = [box.x + 20, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 30, y + 30, { steps: 5 });
  await expect(page.getByTestId('issue-card-PAN-106').locator('xpath=ancestor::*[contains(@class, "opacity-30")]'), 'the card is dragged').toHaveCount(1);
  await page.mouse.move(x, y, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByTestId('issue-card-PAN-106').locator('xpath=ancestor::*[contains(@class, "opacity-30")]')).toHaveCount(0);
  await expect(drawer(page)).toHaveCount(0);
  expect(pathOf(page)).toBe('/work/board');
  expect(context.pages()).toHaveLength(1);
});

for (const [name, path_, shown] of [
  ['in the drawer', '/work/board?issue=PAN-106', drawer],
  ['as full page', '/command-deck/overdeck/PAN-106', main],
] as const) {
  test(`the issue ${name}: a click on its own number in a text opens its tracker page`, async ({ page, context }) => {
    const tracker = 'https://github.com/acme/overdeck/issues/106';
    await context.route('https://github.com/**', (route) => route.fulfill({ contentType: 'text/html', body: 'page' }));
    const description = `This is [PAN-106](/issues/PAN-106), or [its page](${tracker}), before [PAN-111](/issues/PAN-111).`;
    await seedIssuePlaces(page, { issues: [{ id: 'PAN-106', title: titleOf('PAN-106'), issue: { url: tracker, description }, derived: { state: 'backlog' } }] });
    await page.setViewportSize(WINDOWS[1440]);
    await page.goto(`${dashboard.baseUrl}${path_}`, { waitUntil: 'domcontentloaded' });
    const own = shown(page).getByRole('link', { name: 'PAN-106', exact: true }).and(page.locator('[data-issue-id]'));
    await expect(own).toBeVisible({ timeout: 30_000 });
    const address = pathOf(page);
    for (const link of [own, shown(page).getByRole('link', { name: 'its page', exact: true })]) {
      const opened = context.waitForEvent('page');
      await link.click();
      const tab = await opened;
      await expect.poll(() => tab.url()).toBe(tracker);
      await tab.close();
      expect(pathOf(page)).toBe(address);
    }
    await shown(page).getByRole('link', { name: 'PAN-111', exact: true }).click();
    await expect(drawer(page)).toHaveAccessibleName('Issue PAN-111');
  });
}

test('the arrow of a merge-train row unfolds it, and opens nothing', async ({ page }) => {
  await open(page, { path: '/work/merge' }, 1440);
  await page.getByRole('button', { name: 'Expand PAN-103' }).click({ timeout: 30_000 });
  await expect(page.getByTestId('train-car-detail-PAN-103')).toBeVisible();
  await expect(drawer(page)).toHaveCount(0);
});

test('at 390 px the close button stays at the top right of the drawer in each state', async ({ page }) => {
  for (const issue of ['PAN-101', 'PAN-102', 'PAN-103', 'PAN-105', 'PAN-106', 'PAN-107']) {
    await open(page, { path: `/work/board?issue=${issue}` }, 390);
    await expect(drawer(page)).toHaveAccessibleName(`Issue ${issue}`, { timeout: 30_000 });
    await expect(drawer(page).getByRole('button', { name: 'Full page' })).toBeVisible({ timeout: 30_000 });
    // The drawer slides in, and the two boxes are read one after the other: read them where it comes to rest.
    await drawer(page).evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
    const [box, close] = await Promise.all([drawer(page).boundingBox(), drawer(page).getByRole('button', { name: 'Close issue drawer' }).boundingBox()]);
    expect(box!.x + box!.width - close!.x - close!.width, `${issue}: from the right edge`).toBeLessThanOrEqual(20);
    expect(close!.y - box!.y, `${issue}: from the top`).toBeLessThanOrEqual(14);
  }
});

test('at 390 px the issue on the card "To approve" is high enough for a finger', async ({ page }) => {
  await open(page, { path: '/resources' }, 390);
  await page.getByTestId('to-approve-indicator').click();
  const issue = page.getByTestId('to-approve-card').getByRole('link', { name: /PAN-106/ }).first();
  await expect(issue).toBeVisible();
  expect((await issue.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

test('"pop into dock" on the hover card docks the issue and opens nothing', async ({ page }) => {
  await open(page, { path: '/work/board' }, 1440);
  const card = page.getByTestId('issue-card-PAN-106').getByText(titleOf('PAN-106'));
  await expect(card).toBeVisible({ timeout: 30_000 });
  await settled(page);
  await card.hover();
  await hoverCard(page).getByRole('button', { name: 'pop into dock' }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('overdeck:convo-dock'))).toContain('PAN-106');
  await expect(drawer(page)).toHaveCount(0);
  expect(pathOf(page)).toBe('/work/board');
});

for (const [name, path_, button, panel, issue] of [
  ['Needs you', '/orders?project=overdeck', 'flywheel-needs-you-indicator', 'needs-you-panel', 'PAN-105'],
  ['To approve', '/resources', 'to-approve-indicator', 'to-approve-card', 'PAN-106'],
] as const) {
  test(`a press on the hover card leaves the panel "${name}" open`, async ({ page }) => {
    await open(page, { path: path_ }, 1440);
    await expect(async () => {
      if (!await page.getByTestId(panel).first().isVisible()) await page.getByTestId(button).click();
      await expect(page.getByTestId(panel).getByText(issue).first()).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 25_000 });
    await settled(page);
    await page.getByTestId(panel).getByText(issue).first().hover();
    await hoverCard(page).getByTestId('issue-peek-state').click();
    await expect(hoverCard(page)).toBeVisible();
    await expect(page.getByTestId(panel).first()).toBeVisible();
  });
}

test('Start an issue: a chosen issue of the list shows its hover card over the window', async ({ page }) => {
  await open(page, { path: '/command-deck/overdeck' }, 1440);
  await page.getByTestId('project-home').getByRole('button', { name: 'Start an issue…' }).click({ timeout: 30_000 });
  const option = page.getByRole('dialog', { name: 'Start an issue' }).getByRole('option', { name: /PAN-106/ });
  await option.hover();
  await expect(hoverCard(page)).toContainText('PAN-106');
  await cardIsWhole(hoverCard(page));
  await picture(page, 'start-issue-hover');
});

test('the issue line of the Live tab opens the drawer over the conversation', async ({ page }) => {
  await open(page, { path: `/conv/${CONVERSATION.id}`, liveTab: true }, 1440);
  await page.getByRole('tab', { name: /^Live/ }).click({ timeout: 30_000 });
  await page.locator('[data-dock-panel="PAN-101"]').getByRole('link', { name: /^PAN-101 · / }).click();
  await expect(drawer(page)).toHaveAccessibleName('Issue PAN-101');
  expect(new URL(page.url()).pathname).toBe(`/conv/${CONVERSATION.id}`);
  await picture(page, 'live-tab-1440');
});

test('a number in a conversation opens in a new tab with Ctrl, and other words are no links', async ({ page, context }) => {
  await open(page, { path: `/conv/${CONVERSATION.id}` }, 1440);
  const number = main(page).getByRole('link', { name: 'PAN-106', exact: true });
  await expect(number).toBeVisible({ timeout: 30_000 });
  for (const text of ['UTF-8', '#123']) await expect(main(page).getByRole('link', { name: text, exact: true })).toHaveCount(0);
  const opened = context.waitForEvent('page');
  await number.click({ modifiers: ['ControlOrMeta'] });
  expect(new URL((await opened).url()).pathname).toBe('/issues/PAN-106');
  await expect(drawer(page)).toHaveCount(0);
});

test('a tracker link of a request: a click keeps the card where it is, Ctrl opens the tracker, and a pull request opens', async ({ page, context }) => {
  // Nothing leaves the machine.
  for (const host of ['https://github.com/**', 'https://fly.io/**']) await context.route(host, (route) => route.fulfill({ contentType: 'text/html', body: 'page' }));
  const pullRequest = 'https://github.com/acme/overdeck/pull/940';
  await seedIssuePlaces(page);
  await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: flywheelStatusAsking(ASKED_REQUEST, flywheelRequest('Look at the pull request', pullRequest, 'It waits.')) }));
  await page.setViewportSize(WINDOWS[1440]);
  await page.goto(`${dashboard.baseUrl}/flywheel`, { waitUntil: 'domcontentloaded' });
  const title = askedCard(page).getByTestId('flywheel-needs-you-link');
  await expect(title).toBeVisible({ timeout: 30_000 });
  await settled(page);
  const jump = page.getByTestId('flywheel-needs-you-jump-status');

  for (const link of [title, askedCard(page).getByTestId('flywheel-request-text').getByRole('link', { name: ASKED.issue })]) {
    await link.click();
    await expect(drawer(page)).toHaveAccessibleName(`Issue ${ASKED.issue}`);
    await expect(jump).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
  }

  for (const [link, url, modifiers] of [
    [title, ASKED.url, ['ControlOrMeta']],
    [page.getByTestId('flywheel-needs-you-link').filter({ hasText: 'Look at the pull request' }), pullRequest, []],
  ] as const) {
    const opened = context.waitForEvent('page');
    await link.click({ modifiers: [...modifiers] });
    await expect.poll(async () => (await opened).url()).toBe(url);
    await expect(drawer(page)).toHaveCount(0);
    await expect(jump).toHaveCount(0);
  }
  expect(pathOf(page)).toBe('/flywheel');
});

test('"Full page" opens the project tab of the issue, and Back returns to the page', async ({ page }) => {
  await open(page, { path: '/work/board' }, 1440);
  await page.getByTestId('issue-card-PAN-106').getByText(titleOf('PAN-106')).click({ timeout: 30_000 });
  await drawer(page).getByRole('button', { name: 'Full page' }).click();
  await expect(drawer(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/command-deck\/overdeck\/PAN-106/);
  await expect(main(page).getByTestId('issue-top-band')).toBeVisible();
  await picture(page, 'full-page-1440');
  await page.goBack();
  await expect(page).toHaveURL(/\/work\/board$/);
  await expect(page.getByTestId('issue-card-PAN-106')).toBeVisible();
});

for (const width of [1440, 390] as const) {
  test(`the address of an issue opens the full page in a desktop window of ${width} px`, async ({ page }) => {
    await open(page, { path: '/issues/PAN-106' }, width);
    await expect(page).toHaveURL(/\/command-deck\/overdeck\/PAN-106/, { timeout: 30_000 });
    await expect(main(page).getByTestId('issue-top-band')).toBeVisible({ timeout: 30_000 });
    await expect(drawer(page)).toHaveCount(0);
  });
}

test('the address of an issue opens the phone screen on a phone', async ({ browser }) => {
  const { defaultBrowserType: _engine, ...phone } = devices['iPhone 13'];
  const context = await browser.newContext({ ...phone, screen: { width: 390, height: 844 } });
  const page = await context.newPage();
  await seedIssuePlaces(page);
  await page.goto(`${dashboard.baseUrl}/issues/PAN-106`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/m\/pipeline\?issue=PAN-106/, { timeout: 30_000 });
  await expect(page.getByText(titleOf('PAN-106'), { exact: true }).last()).toBeInViewport({ timeout: 30_000 });
  await picture(page, 'address-phone');
  await context.close();
});

test('"Actions" in the drawer opens one menu over the Board', async ({ page }) => {
  await open(page, { path: '/work/board?issue=PAN-106' }, 1440);
  await drawer(page).getByRole('button', { name: 'Issue actions' }).click({ timeout: 30_000 });
  await expect(page.getByRole('menu')).toHaveCount(1);
  await picture(page, 'actions-menu-1440');
});
