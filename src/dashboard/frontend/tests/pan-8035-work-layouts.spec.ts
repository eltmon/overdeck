/**
 * PAN-8035: Board and List of Work are one page. Each filter shows the same issues in both layouts and stays in the
 * address, "Flywheel" shows the steps of the server's status, and old addresses open the right layout. At 390 and
 * 1440 px, and no page scrolls sideways. Saves the pictures in docs/screenshots/pan-8035/.
 *
 * Runs against an isolated dashboard, never the operator's, in the browser context of the test. The states are seeded
 * through the snapshot cache and `/ws/rpc` is closed, as in pan-8028-same-words.spec.ts. `npm run build` first.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { DerivedIssueState, FlywheelDerivedStatus } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PICTURES = path.resolve(HERE, '../../../../docs/screenshots/pan-8035');
const FLYWHEEL = JSON.parse(readFileSync(path.join(HERE, 'fixtures/flywheel-board-status.json'), 'utf8')) as FlywheelDerivedStatus;
const PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: FLYWHEEL.projectRoot, githubRepo: 'acme/overdeck', issuePrefixes: ['PAN'] },
  { key: 'myn', name: 'Mind Your Now', path: '/repos/myn', issuePrefixes: ['MIN'] },
];
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const PR = { url: 'https://github.test/pull/8', number: 8, reviewState: 'none', checks: 'pending', mergeable: true } as const;
const TRACKER = { todo: 'Todo', in_progress: 'In Progress', in_review: 'In Review', done: 'Done', canceled: 'Canceled' } as const;

interface Seed { id: string; title: string; tracker: keyof typeof TRACKER; derived?: Omit<DerivedIssueState, 'issueId'>; labels?: string[]; agent?: true; extra?: Record<string, unknown> }
const SEEDS: readonly Seed[] = [
  { id: 'PAN-9701', title: 'Sort the notes by date', tracker: 'todo', derived: { state: 'backlog' }, labels: ['ready', 'notes'] },
  { id: 'PAN-9702', title: 'Fold the long lists', tracker: 'todo', derived: { state: 'parked' } },
  { id: 'MIN-9703', title: 'Remind me on the phone', tracker: 'todo', labels: ['phone'] },
  { id: 'PAN-9704', title: 'Keep the draft of a message', tracker: 'todo', derived: { state: 'planned' }, extra: { hasPlan: true } },
  { id: 'PAN-9705', title: 'Remember the last open project', tracker: 'todo', derived: { state: 'working', agentLive: true }, agent: true },
  { id: 'PAN-9706', title: 'Close the menu with Escape', tracker: 'in_progress', derived: { state: 'working', agentLive: true }, agent: true },
  { id: 'MIN-9707', title: 'Share a note with a friend', tracker: 'in_progress', extra: { source: 'linear' } },
  { id: 'PAN-9708', title: 'Count the words of a note', tracker: 'in_review', derived: { state: 'in-review', pr: PR } },
  { id: 'PAN-9709', title: 'Read the settings only once', tracker: 'in_progress', derived: { state: 'changes-requested', pr: { ...PR, reviewState: 'changes-requested', checks: 'red' } } },
  { id: 'PAN-9710', title: 'Show the newest release first', tracker: 'in_review', derived: { state: 'ready', pr: { ...PR, reviewState: 'approved', approvedAtHead: true, checks: 'green' } } },
  { id: 'PAN-9711', title: 'Mark the open tab', tracker: 'in_review', derived: { state: 'merged' } },
  { id: 'PAN-9712', title: 'Print a note on one page', tracker: 'done', derived: { state: 'closed' }, labels: ['closed-out'] },
  ...Array.from({ length: 14 }, (_, index): Seed => ({ id: `PAN-${9720 + index}`, title: `Finished change ${index + 1}`, tracker: 'done', derived: { state: 'closed' }, extra: { completedAt: minutesAgo(600 + index * 60) } })),
];
const CANCELED: readonly Seed[] = [
  { id: 'PAN-9790', title: 'Send notes by fax', tracker: 'canceled', labels: ['wontfix'] },
  { id: 'MIN-9791', title: 'Remind me twice', tracker: 'canceled', labels: ['duplicate'] },
];
const DONE = SEEDS.slice(12).map(({ id }) => id);

/** Each filter, and the issues that both layouts show for it. */
const FILTERS: ReadonlyArray<{ search: string; ids: readonly string[] }> = [
  { search: '', ids: [...SEEDS.slice(0, 11).map(({ id }) => id), ...DONE.slice(0, 11)] },
  { search: '?done=all&closedOut=1', ids: SEEDS.map(({ id }) => id) },
  { search: '?phase=not-started', ids: ['PAN-9701', 'PAN-9702', 'MIN-9703', 'MIN-9707'] },
  { search: '?phase=planned', ids: ['PAN-9704'] },
  { search: '?phase=building', ids: ['PAN-9705', 'PAN-9706'] },
  { search: '?phase=review&sort=open', ids: ['PAN-9708', 'PAN-9709', 'PAN-9710'] },
  { search: '?phase=done', ids: ['PAN-9711', ...DONE.slice(0, 11)] },
  { search: '?blocked=1', ids: ['PAN-9709'] },
  { search: '?noPr=1', ids: ['PAN-9708', 'PAN-9709'] },
  { search: '?ready=1', ids: ['PAN-9701'] },
  { search: '?project=myn', ids: ['MIN-9703', 'MIN-9707'] },
  { search: '?q=note&phase=review', ids: ['PAN-9708'] },
  { search: '?show=canceled', ids: CANCELED.map(({ id }) => id) },
  { search: '?project=myn&show=canceled', ids: ['MIN-9791'] },
];

test.setTimeout(180_000);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const issueOf = ({ id, title, tracker, labels = [], extra }: Seed) => ({
  id, identifier: id, title, labels, priority: 2, state: tracker, status: TRACKER[tracker], source: 'github',
  url: `https://github.test/issues/${id.slice(4)}`, createdAt: minutesAgo(3000), updatedAt: minutesAgo(5), ...extra,
});

async function open(page: Page, route: string): Promise<void> {
  const working = SEEDS.filter(({ agent }) => agent);
  const data = {
    sequence: 1, timestamp: minutesAgo(0), specialists: [],
    agents: working.map(({ id }) => ({ id: `agent-${id.toLowerCase()}`, issueId: id, role: 'work', status: 'running', model: 'claude-opus-5-6', startedAt: minutesAgo(40), lastActivity: minutesAgo(1) })),
    backendPanes: working.map(({ id }) => ({ id: `pane-${id}`, issue: id, role: 'work', harness: 'claude-code', model: 'claude-opus-5-6', state: 'working' })),
    issues: SEEDS.map(issueOf),
    derivedIssueStates: SEEDS.flatMap(({ id, derived }) => (derived ? [{ issueId: id, ...derived }] : [])),
  };
  await page.addInitScript((cache) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { data, timestamp: minutesAgo(0), issuesStripped: false });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: PROJECTS }));
  await page.route('**/api/issues?cycle=canceled*', (r) => r.fulfill({ json: CANCELED.map(issueOf) }));
  await page.route('**/api/flywheel/status', (r) => r.fulfill({ json: FLYWHEEL }));
  await page.route('**/api/pipeline/membership*', (r) => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/costs/summary*', (r) => r.fulfill({ json: { week: { totalCost: 0 }, today: { totalCost: 0 } } }));
  await page.route('**/api/metrics/summary', (r) => r.fulfill({ json: { today: { totalCost: 0, agentCount: 2, activeCount: 2, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } } }));
  await page.route('**/api/sync-status', (r) => r.fulfill({ json: { banner: false } }));
  await pollStatusRoutes(page);
  await page.goto(`${dashboard.baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
}

const address = (page: Page) => page.evaluate(() => window.location.pathname + window.location.search);
/** The parameters by name, because their order says nothing. */
const parameters = (search: string) => Object.fromEntries([...new URLSearchParams(search)].sort(([a], [b]) => a.localeCompare(b)));
const shownIds = (page: Page, layout: 'board' | 'list') => page
  .locator(`[data-component="${layout === 'board' ? 'issue-card' : 'issue-row'}"][data-issue-id]`)
  .evaluateAll((all) => all.map((element) => element.getAttribute('data-issue-id')!).sort());
const stepCards = (page: Page) => page.locator('[data-testid^="flywheel-lane-"][data-testid]:not([data-testid="flywheel-lane-board"])').evaluateAll((steps) => steps.map((step) => ({
  step: step.getAttribute('data-testid')!.replace('flywheel-lane-', ''),
  cards: [...step.querySelectorAll('[data-testid^="flywheel-card-"], [data-testid^="flywheel-shipped-card-"]')].map((card) => card.getAttribute('data-testid')!.replace(/^flywheel-(shipped-)?card-/, '')).sort(),
})));
async function sideways(page: Page, name: string): Promise<void> {
  expect(await page.evaluate(() => {
    const wide = [document.documentElement, document.getElementById('work-panel'), document.querySelector('[data-testid="work-filter-bar"]')];
    return wide.map((element) => (element ? element.scrollWidth - element.clientWidth : 0));
  }), `${name} scrolls sideways`).toEqual([0, 0, 0]);
}

for (const width of [1440, 390]) {
  test.describe(`at ${width} px`, () => {
    // So high that the List draws every row.
    test.use({ viewport: { width, height: 5000 } });

    test('each filter shows the same issues in both layouts, and stays in the address', async ({ page }) => {
      for (const { search, ids } of FILTERS) {
        await open(page, `/work/board${search}`);
        await expect.poll(() => shownIds(page, 'board'), { message: `Board ${search}`, timeout: 30_000 }).toEqual([...ids].sort());
        await sideways(page, `Board ${search}`);
        await page.getByTestId('work-tab-list').click();
        await expect.poll(() => shownIds(page, 'list'), { message: `List ${search}`, timeout: 30_000 }).toEqual([...ids].sort());
        await sideways(page, `List ${search}`);
        expect(new URL(page.url()).pathname).toBe('/work/list');
        expect(parameters(new URL(page.url()).search), search).toEqual(parameters(search));
        await page.getByTestId('work-tab-board').click();
        await expect.poll(() => shownIds(page, 'board'), { message: `Board again ${search}` }).toEqual([...ids].sort());
        expect(parameters(new URL(page.url()).search), search).toEqual(parameters(search));
      }
    });

    // The ticket of MIN-9707 says in progress, and Overdeck knows nothing of it.
    test('no row under Building or Review and merge says "Not started"', async ({ page }) => {
      const says = () => page.locator('[data-component="issue-row"][data-issue-id]').allInnerTexts();
      await open(page, '/work/list?phase=not-started');
      await expect.poll(says, { timeout: 30_000 }).toHaveLength(4);
      // It stands first, so that somebody finds it.
      const words = (await says()).map((text) => /In progress in Linear|Not started|Parked/.exec(text)?.[0]);
      expect(words[0]).toBe('In progress in Linear');
      expect(words.slice(1).sort()).toEqual(['Not started', 'Not started', 'Parked']);
      for (const [phase, rows] of [['building', 2], ['review', 3]] as const) {
        await open(page, `/work/list?phase=${phase}`);
        await expect.poll(says, { timeout: 30_000 }).toHaveLength(rows);
        expect((await says()).filter((text) => /not started/i.test(text)), phase).toEqual([]);
      }
    });

    test('the controls write the address, and a reload keeps it', async ({ page }) => {
      await open(page, '/work/board');
      // On a narrow page the bar leaves the room to the issues until somebody opens it.
      await expect(page.getByTestId('work-tab-board')).toBeVisible({ timeout: 30_000 });
      if (width === 390) await page.getByTestId('work-filters-toggle').click();
      else await expect(page.getByTestId('work-filters-toggle')).toBeHidden();
      await sideways(page, 'the open filters');
      await page.getByTestId('work-phase-review').click();
      await page.getByTestId('work-switch-blocked').click();
      await expect.poll(() => shownIds(page, 'board')).toEqual(['PAN-9709']);
      expect(parameters(new URL(page.url()).search)).toEqual({ blocked: '1', phase: 'review' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => shownIds(page, 'board'), { timeout: 30_000 }).toEqual(['PAN-9709']);
      await expect(page.getByTestId('work-filter-indicator')).toContainText('Only Review and merge, blocked');
    });

    test('old addresses open the right layout with the filter', async ({ page }) => {
      for (const [from, to, layout, ids] of [
        ['/board', '/work/board', 'board', FILTERS[0]!.ids],
        ['/pipeline?phase=ship', '/work/list?phase=ship', 'list', ['PAN-9708', 'PAN-9709', 'PAN-9710']],
        ['/work/list?phase=ready', '/work/list?phase=ready', 'list', ['PAN-9701']],
      ] as const) {
        await open(page, from);
        await expect.poll(() => shownIds(page, layout), { message: from, timeout: 30_000 }).toEqual([...ids].sort());
        expect(await address(page)).toBe(to);
      }
    });

    test('"Flywheel" shows the steps of the status in both layouts, from the link of its page', async ({ page }) => {
      await open(page, '/flywheel');
      await expect(page.getByTestId('flywheel-work-link')).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('flywheel-lane-board')).toHaveCount(0);
      await expect(page.getByTestId('flywheel-board-count')).toContainText(`${FLYWHEEL.inFlight.length} in flight`);
      await page.getByTestId('flywheel-work-link').click();
      expect(await address(page)).toBe('/work/board?show=flywheel');
      await expect(page.getByTestId('flywheel-lane-board')).toBeVisible({ timeout: 30_000 });
      const board = await stepCards(page);
      expect(board.map(({ step }) => step)).toEqual(['plan', 'build', 'checks', 'review', 'merge', 'deploy', 'done']);
      expect(board.slice(0, 5).flatMap(({ cards }) => cards).sort()).toEqual(FLYWHEEL.inFlight.map(({ issueId }) => issueId).sort());
      expect(board.slice(5).flatMap(({ cards }) => cards)).toHaveLength(FLYWHEEL.shipped.merges.length);
      await sideways(page, 'Flywheel as Board');
      await page.getByTestId('work-tab-list').click();
      await expect(page.locator('[data-testid="flywheel-lane-board"][data-layout="list"]')).toBeVisible();
      expect(await stepCards(page)).toEqual(board);
      expect(await address(page)).toBe('/work/list?show=flywheel');
      await sideways(page, 'Flywheel as List');
      await page.getByTestId('work-project').selectOption('myn');
      await expect(page.getByText('The Flywheel works on Overdeck. It has no issue of Mind Your Now.')).toBeVisible();
      await expect(page.locator('[data-testid^="flywheel-card-"]')).toHaveCount(0);
    });

    test('pictures', async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      for (const [name, route, ready] of [
        ['board', '/work/board', '[data-testid="issue-card-MIN-9707"]'],
        ['list', '/work/list', '[data-component="issue-row"]'],
        ['board-filtered', '/work/board?phase=review&noPr=1', '[data-testid="issue-card-PAN-9708"]'],
        ['flywheel-board', '/work/board?show=flywheel', '[data-testid="flywheel-lane-board"]'],
        ['flywheel-list', '/work/list?show=flywheel', '[data-testid="flywheel-lane-board"]'],
        ['flywheel-page', '/flywheel', '[data-testid="flywheel-work-link"]'],
      ] as const) {
        await open(page, route);
        await expect(page.locator(ready).first()).toBeVisible({ timeout: 60_000 });
        if (name === 'flywheel-page') await page.getByTestId('flywheel-work-link').scrollIntoViewIfNeeded();
        await sideways(page, name);
        if (name === 'board' || name === 'list') await expect(page.locator(ready).first(), `${name} shows an issue without scrolling`).toBeInViewport();
        await page.screenshot({ path: `${PICTURES}/${name}-${width}.png`, animations: 'disabled' });
      }
    });
  });
}
