/**
 * PAN-7616: an issue says what it waits for in the same words on its row, its hover card and its
 * page; no row cuts a time, down to a left list of 200 px and a phone of 390 px; and the bar of
 * steps has its own color for work, wait and the present step in every theme. Saves the pictures
 * in docs/screenshots/pan-7616/.
 *
 * Runs against an isolated dashboard, never the operator's. As in pan-7452-merged-words.spec.ts
 * the states are seeded through the snapshot cache and `/ws/rpc` is closed. `npm run build` first.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { DerivedIssueState, IssueStepSpan } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOnIssues } from './fixtures/left-lists.js';
import { fetchForRoute } from './fixtures/route-teardown.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-7616');
const PROJECT = 'overdeck';
const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

const at = (ms: number) => new Date(ms).toISOString();
const PR = { url: 'https://github.test/pull/8', number: 8, reviewState: 'none', checks: 'pending', mergeable: true } as const;
const APPROVED = { ...PR, reviewState: 'approved', approvedAtHead: true } as const;
const USUAL = { plan: 9 * MIN, start: 6 * MIN, build: 50 * MIN, review: 20 * MIN, tests: 12 * MIN, restart: 40 * MIN };

/** Planned, waited and built, then the given stays; the last one is not over. Each is [step, its length]. */
function spans(...stays: ReadonlyArray<readonly [IssueStepSpan['step'], number]>): IssueStepSpan[] {
  const all = [['plan', 14 * MIN], ['start', 2 * HOUR], ['build', 95 * MIN], ...stays] as ReadonlyArray<readonly [IssueStepSpan['step'], number]>;
  let end = NOW;
  return [...all].reverse().map(([step, ms], index): IssueStepSpan => {
    const from = end - ms;
    const span = index === 0 ? { step, from } : { step, from, to: end };
    end = from;
    return span;
  }).reverse();
}

/** Nobody knows since when: the row and the badge leave the time out (PAN-7647). */
const NO_TIME = '';

interface Row { id: string; title: string; words: string; time: string; state: Omit<DerivedIssueState, 'issueId'> }
const row = (n: number, title: string, words: string, time: string, state: Row['state']): Row =>
  ({ id: `PAN-997${String(n).padStart(2, '0')}`, title, words, time, state: { ...state, times: { usual: USUAL, ...state.times! } } });

const ROWS: Row[] = [
  row(1, 'Sort the backlog by rank', 'In review', '18m', { state: 'in-review', pr: PR, times: { spans: spans(['review', 18 * MIN]) } }),
  row(2, 'Keep the draft when a send fails', 'Changes requested', '7m', { state: 'changes-requested', pr: PR, times: { spans: spans(['review', 21 * MIN], ['build', 7 * MIN]) } }),
  row(3, 'Read the settings only once', 'In review again', 'under 1m', { state: 'changes-requested', pr: PR, times: { spans: spans(['review', 21 * MIN], ['build', 30 * MIN], ['review', 20_000]) } }),
  row(4, 'Name the machine in the title of the window', 'Approved, 2 tests left', '43m', { state: 'in-review', pr: { ...APPROVED, checksLeft: 2 }, times: { spans: spans(['review', 21 * MIN], ['tests', 43 * MIN]) } }),
  row(5, 'Close the menu with Escape', 'Approved, a test failed', '9m', { state: 'in-review', pr: { ...APPROVED, checks: 'red' }, times: { spans: spans(['review', 21 * MIN], ['tests', 9 * MIN]) } }),
  row(6, 'Count the words of a note', 'Approved, waits for the merge', '2h 5m', { state: 'ready', pr: { ...APPROVED, checks: 'green' }, times: { spans: spans(['review', 21 * MIN], ['tests', 11 * MIN], ['merge', 125 * MIN]) } }),
  row(7, 'Show the newest release first', 'Merged, waits for a restart', '1d 3h', { state: 'merged', closeOut: { status: 'not-live' }, times: { spans: spans(['review', 21 * MIN], ['tests', 11 * MIN], ['restart', 27 * HOUR]) } }),
  row(8, 'Write the time zone beside the time', 'Live, closes by itself in 39 min', '12m', {
    state: 'merged', closeOut: { status: 'scheduled', closesAt: at(NOW + 39 * MIN) }, times: { spans: spans(['review', 21 * MIN], ['tests', 11 * MIN], ['restart', 65 * MIN], ['closing', 12 * MIN]) },
  }),
  row(9, 'Remember the width of the list', 'Merged, not closed: a branch still has unmerged commits', NO_TIME, {
    state: 'merged', closeOut: { status: 'held', reason: 'a branch still has unmerged commits', details: 'The branch has commits that are not merged.', needsYou: true },
    times: { spans: [...spans(['review', 21 * MIN]).slice(0, 3), { step: 'closing', from: null }] },
  }),
];
/** What the top of the page says of these words (PAN-8028). */
const HEADLINES: Record<string, string> = {
  'In review': 'A reviewer reads the change', 'In review again': 'A reviewer reads the change', 'Changes requested': 'The review found problems',
  'Approved, 2 tests left': 'Approved, the last tests run', 'Approved, waits for the merge': 'Ready to merge',
};
const headlineOf = (words: string) => HEADLINES[words] ?? (/^(Merged|Live),/.test(words) ? 'Merged' : words);
/** Open since a little before the first step. */
const opened = ({ state }: Row) => (state.times!.spans[0]!.from ?? NOW) - 5 * HOUR;

const LOOKS = (['ledger', 'broadsheet', 'blueprint'] as const).flatMap((design) => (['light', 'dark'] as const).map((mode) => ({ design, mode })));
type Look = (typeof LOOKS)[number];

test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

async function open(page: Page, route: string, { look = { design: 'broadsheet', mode: 'light' }, listWidth }: { look?: Look; listWidth?: number } = {}): Promise<void> {
  await page.clock.setFixedTime(new Date(NOW));
  const snapshot = {
    sequence: 1, timestamp: at(NOW), specialists: [], backendPanes: [], agents: [],
    issues: ROWS.map((entry) => ({
      id: entry.id, identifier: entry.id, title: entry.title, labels: [], priority: 2, state: 'in_review', status: 'In Review', source: 'github',
      url: `https://github.test/issues/${entry.id.slice(4)}`, createdAt: at(opened(entry)), updatedAt: at(NOW),
    })),
    derivedIssueStates: ROWS.map(({ id, state }) => ({ issueId: id, ...state })),
  };
  await page.addInitScript(({ cache, design, mode, width }) => {
    localStorage.setItem('overdeck.ui.designLanguage', design);
    localStorage.setItem('overdeck.ui.theme', mode);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'false');
    if (width) localStorage.setItem('overdeck.ui.leftColumnWidth', String(width));
    localStorage.setItem('overdeck:bots-hint-seen', '1'); // Its hint covers the rows.
    sessionStorage.setItem('overdeck.logoSting.played', '1');
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
  }, { cache: { data: snapshot, timestamp: at(NOW), issuesStripped: false }, ...look, width: listWidth });
  await openOnIssues(page, [PROJECT], { mergedOpen: true });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  // The server's own theme would replace the one under test.
  await page.route('**/api/settings', async (r) => {
    const fetched = await fetchForRoute(r, (response) => response.json());
    if (fetched) await r.fulfill({ response: fetched.response, json: { ...fetched.body, ui: { ...fetched.body.ui, theme: look.design } } });
  });
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{
    key: PROJECT, name: PROJECT, path: '/home/dev/Projects/overdeck', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'],
  }] }));
  await page.route('**/api/issues/resource-allocated*', (r) => r.fulfill({ json: ROWS.map(({ id, title, state }) => ({
    issueId: id, title, projectName: PROJECT, branch: `feature/${id.toLowerCase()}`, status: 'idle', stateLabel: 'In Review', state: state.state,
    agentStatus: null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [],
  })) }));
  await page.route('**/api/pipeline/membership*', (r) => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/costs/summary*', (r) => r.fulfill({ json: { week: { totalCost: 0 }, today: { totalCost: 0 } } }));
  await page.route('**/api/sync-status', (r) => r.fulfill({ json: { banner: false } }));
  await pollStatusRoutes(page);
  await page.goto(`${dashboard.baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
}

const listRow = (page: Page, id: string) => page.locator(`[data-component="feature-item"][data-issue-id="${id}"]`);
const card = (page: Page) => page.locator('[data-component="issue-peek"]');

/** Rests the pointer on the row until the card of that row stands (PAN-8147). */
async function pointAt(page: Page, id: string): Promise<void> {
  // Every row gets its "none" line when the list of conversations arrives, and moves down.
  await expect(page.getByTestId('feature-empty')).toHaveCount(ROWS.length);
  // A row that a late notice moves from under the pointer shows no card, so point at it again.
  await expect(async () => {
    await page.mouse.move(1200, 980);
    await expect(card(page)).toHaveCount(0);
    await listRow(page, id).getByTestId('issue-state-words').hover();
    await expect(card(page)).toContainText(id, { timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

test('the row, the hover card and the page say the same of every state', async ({ page }) => {
  await open(page, `/command-deck/${PROJECT}`);
  for (const { id, words, time } of ROWS) {
    await expect(listRow(page, id).getByTestId('issue-state-words')).toHaveText(words, { timeout: 30_000 });
    await expect(listRow(page, id).getByTestId('issue-state-time')).toHaveText(time === NO_TIME ? [] : [time]);
    await pointAt(page, id);
    await expect(card(page).getByTestId('issue-peek-state')).toHaveText(words);
    await expect(card(page).getByTestId('issue-times-bar')).toBeVisible();
    await listRow(page, id).getByTestId('issue-state-words').click();
    await expect(page).toHaveURL(new RegExp(id));
    await expect(page.getByTestId('status-narrative').first()).toHaveText(headlineOf(words));
    await expect(page.getByTestId('drawer-state-badge').first()).toHaveText(time === NO_TIME ? words : `${words} ${time}`);
    await page.keyboard.press('Escape'); // A click opens the drawer over the list (PAN-8027).
    await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
  }
});

test('the list at its default width cuts only words that need more than a line', async ({ page }) => {
  await open(page, `/command-deck/${PROJECT}`);
  await expect(listRow(page, ROWS.at(-1)!.id)).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready);
  const cut = await page.locator('[data-component="feature-item"] [data-testid="issue-state-words"]').evaluateAll((all) => all.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent));
  expect(cut).toEqual([ROWS.at(-1)!.words]);
  expect(await page.evaluate(timeProblems, '[data-component="feature-item"] [data-component="issue-state-line"]')).toEqual([]);
});

/** What is wrong with the times under `selector`: cut, broken over two lines, or outside their row. */
function timeProblems(selector: string): string[] {
  const found: string[] = [];
  const rows = [...document.querySelectorAll<HTMLElement>(selector)];
  if (rows.length === 0) found.push('no rows');
  for (const line of rows) {
    const name = line.closest('[data-issue-id]')?.getAttribute('data-issue-id');
    const times = line.querySelectorAll<HTMLElement>('[data-testid="issue-state-time"], [data-testid="issue-open-time"]');
    if (times.length !== (name === 'PAN-99709' ? 1 : 2)) found.push(`${name}: ${times.length} times`);
    for (const time of times) {
      const box = time.getBoundingClientRect();
      if (time.getClientRects().length !== 1 || box.height > 24 || box.width === 0) found.push(`${name}: "${time.textContent}" is not on one line`);
      for (let up = time.parentElement; up; up = up.parentElement) {
        const outer = up.getBoundingClientRect();
        if (up !== line && getComputedStyle(up).overflowX === 'visible') continue;
        if (box.left < outer.left - 0.5 || box.right > outer.right + 0.5) { found.push(`${name}: "${time.textContent}" leaves <${up.tagName.toLowerCase()} class="${up.className}">`); break; }
      }
    }
  }
  if (document.documentElement.scrollWidth > window.innerWidth) found.push(`the page scrolls sideways by ${document.documentElement.scrollWidth - window.innerWidth} px`);
  return found;
}

test('a left list of 200 px cuts words, never a time', async ({ page }) => {
  await open(page, `/command-deck/${PROJECT}`, { listWidth: 200 });
  await expect(listRow(page, ROWS.at(-1)!.id)).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(timeProblems, '[data-component="feature-item"] [data-component="issue-state-line"]')).toEqual([]);
  await page.screenshot({ path: `${PICTURES}/list-200px.png`, clip: { x: 0, y: 0, width: 420, height: 1000 } });
});

for (const width of [1440, 1100, 900]) {
  test(`the table on Home shows both times of every row in a window of ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await open(page, `/command-deck/${PROJECT}`);
    const rows = page.getByTestId('pipeline-row');
    await expect(rows).toHaveCount(6, { timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(timeProblems, '[data-testid="pipeline-row"]')).toEqual([]);
    await page.getByTestId('backlog-sort-select').selectOption('state');
    await expect(page.locator('[data-phase-group="review"]').getByTestId('pipeline-row').first()).toHaveAttribute('data-issue-id', 'PAN-99704');
    await page.screenshot({ path: `${PICTURES}/home-${width}px.png` });
  });
}

test('the Work list says the words once, without a second badge for them', async ({ page }) => {
  await open(page, '/work/list');
  const line = (id: string) => page.locator(`[data-component="issue-row"][data-issue-id="${id}"]`);
  await expect(line('PAN-99707').getByTestId('issue-state-words')).toHaveText('Merged, waits for a restart', { timeout: 30_000 });
  await expect(line('PAN-99707').locator('[data-component="verb-badge"]')).toHaveCount(0);
  await expect(line('PAN-99704').locator('[data-component="verb-badge"]')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(timeProblems, '[data-component="issue-row"] [data-component="issue-state-line"]')).toEqual([]);
  await page.screenshot({ path: `${PICTURES}/work-list.png` });
});

test.describe('the phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('shows both times of every row, and the steps in the sheet', async ({ page }) => {
    await open(page, '/m/pipeline');
    const line = page.locator('[data-issue-id="PAN-99707"]');
    await expect(line.getByTestId('issue-state-words')).toHaveText('Merged, waits for a restart', { timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(timeProblems, '[data-issue-id] [data-component="issue-state-line"]')).toEqual([]);
    expect(await page.locator('li[data-issue-id] > button').evaluateAll((all) => Math.min(...all.map((el) => el.getBoundingClientRect().height)))).toBeGreaterThanOrEqual(52);
    await page.screenshot({ path: `${PICTURES}/phone-list.png` });

    await line.tap();
    const state = page.getByTestId('mobile-issue-state');
    await expect(state).toContainText('Merged, waits for a restart 1d 3h');
    await expect(state.getByTestId('issue-times-table')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `${PICTURES}/phone-sheet.png` });
  });
});

for (const look of LOOKS) {
  const name = `${look.design}-${look.mode}`;
  test(`the list with a hover card, and the page (${name})`, async ({ page }) => {
    await open(page, `/command-deck/${PROJECT}`, { look });
    await expect(listRow(page, 'PAN-99707').getByTestId('issue-state-words')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('html')).toHaveAttribute('data-theme', look.design);
    await page.evaluate(() => document.fonts.ready);
    await pointAt(page, 'PAN-99707');
    await page.screenshot({ path: `${PICTURES}/list-${name}.png` });

    await listRow(page, 'PAN-99707').getByTestId('issue-state-words').click();
    const bar = page.getByTestId('drawer-details-time').getByTestId('issue-times-bar');
    await expect(bar).toBeVisible();
    await page.mouse.move(1200, 980);
    await expect(card(page)).toHaveCount(0);
    const colors = await bar.locator('[data-tone]').evaluateAll((all) => Object.fromEntries(all.map((el) => [(el as HTMLElement).dataset.tone, getComputedStyle(el).backgroundColor])));
    expect(Object.keys(colors).sort()).toEqual(['present', 'wait', 'work']);
    expect(new Set(Object.values(colors)).size).toBe(3);
    await page.screenshot({ path: `${PICTURES}/page-${name}.png` });
  });
}
