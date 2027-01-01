/**
 * PAN-7647: a list as the operator has it, most of it old planned issues whose begin nobody wrote
 * down. A row leaves that time out, and it reads the same with the full snapshot cache, with a cache
 * that dropped its issues, and without a cache, because the open date comes with the list itself.
 * Saves the pictures in docs/screenshots/pan-7647/.
 *
 * Runs against an isolated dashboard, never the operator's. As in pan-7616-issue-times.spec.ts the
 * states are seeded through the snapshot cache and `/ws/rpc` is closed. `npm run build` first.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { DerivedIssueState, IssueStep } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOnIssues } from './fixtures/left-lists.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-7647');
const PROJECT = 'overdeck';
const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(ms).toISOString();

interface Row {
  id: string;
  title: string;
  /** How long it is open. */
  open: number;
  state: Omit<DerivedIssueState, 'issueId'>;
  /** What the left list shows with its states. */
  words: string;
  time: string | null;
  epic?: { childTotal: number; childDone: number; lastChildClosedAt?: string };
  taskTotals?: { total: number; closed: number };
}
let nextNumber = 99801;
const row = (title: string, open: number, state: Row['state'], words: string, time: string | null, over: Partial<Row> = {}): Row =>
  ({ id: `PAN-${nextNumber++}`, title, open, state, words, time, ...over });
const since = (step: IssueStep, from: number | null) => ({ times: { spans: [{ step, from }] } });
/** Planned, and nobody knows since when. */
const old = (title: string, open: number) => row(title, open, { state: 'planned', ...since('start', null) }, 'Planned, not started', null);

const OLD = [
  old('Export the board as a spreadsheet', 264 * DAY + 5 * HOUR),
  old('Remember the folded groups of each project', 241 * DAY + 3 * HOUR),
  old('Ask before a tab with a draft closes', 203 * DAY),
  old('Show the size of a log before it opens', 180 * DAY + 20 * HOUR),
  old('Search the notes of closed issues', 133 * DAY + 7 * HOUR),
  old('Print a plan on one page', 101 * DAY + 2 * HOUR),
  old('Name the branch in the window title', 77 * DAY + 13 * HOUR),
  old('Sort the machines by their load', 60 * DAY + 1 * HOUR),
];
const DATED = row('Keep the filter when the page reloads', 12 * DAY, { state: 'planned', ...since('start', NOW - (2 * DAY + 4 * HOUR)) }, 'Planned, not started', '2d 4h');
const WAITING = row('Say which rows a search leaves out', 34 * DAY, { state: 'planned', ...since('start', null) }, 'Waiting: Fix the search', '3h 10m');
const PARENT = row('Epic: a calmer issue list', 50 * DAY, { state: 'planned', ...since('start', null) }, 'Planned, not started', null, {
  epic: { childTotal: 3, childDone: 3, lastChildClosedAt: at(NOW - (DAY + 6 * HOUR)) }, taskTotals: { total: 8, closed: 3 },
});
const BUILDING = row('Load the older pages of a chat', 3 * DAY, { state: 'working', agentLive: true, ...since('build', NOW - 95 * 60_000) }, 'Building', '1h 35m');
const REVIEW = row('Close the menu with Escape', 2 * DAY + 2 * HOUR, {
  state: 'in-review', pr: { url: 'https://github.test/pull/8', number: 8, reviewState: 'none', checks: 'pending', mergeable: true }, ...since('review', NOW - 18 * 60_000),
}, 'In review', '18m');
const MERGED = row('Show the newest release first', 5 * DAY, { state: 'merged', closeOut: { status: 'not-live' }, ...since('restart', NOW - 27 * HOUR) }, 'Merged, waits for a restart', '1d 3h');
const ROWS = [...OLD, DATED, WAITING, PARENT, BUILDING, REVIEW, MERGED];

type Cache = 'full' | 'without issues' | 'none';

test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const PIPELINE_STATE = {
  ready: false, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: false, objection: false, epic: false, gate: 'auto',
};

async function open(page: Page, route: string, { cache = 'full', mode = 'light', listWidth }: { cache?: Cache; mode?: 'light' | 'dark'; listWidth?: number } = {}): Promise<void> {
  await page.clock.setFixedTime(new Date(NOW));
  const issues = ROWS.map(({ id, title, open: age }) => ({
    id, identifier: id, title, labels: [], priority: 2, state: 'todo', status: 'Todo', source: 'github',
    url: `https://github.test/issues/${id.slice(4)}`, createdAt: at(NOW - age), updatedAt: at(NOW),
  }));
  const snapshot = {
    sequence: 1, timestamp: at(NOW), specialists: [], backendPanes: [], agents: [], issues: cache === 'full' ? issues : [],
    derivedIssueStates: ROWS.map(({ id, state }) => ({ issueId: id, ...state })),
  };
  await page.addInitScript(({ entry, theme, width }) => {
    localStorage.setItem('overdeck.ui.theme', theme);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'false');
    if (width) localStorage.setItem('overdeck.ui.leftColumnWidth', String(width));
    localStorage.setItem('overdeck:bots-hint-seen', '1'); // Its hint covers the rows.
    sessionStorage.setItem('overdeck.logoSting.played', '1');
    if (entry) localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
  }, { entry: cache === 'none' ? null : { data: snapshot, timestamp: at(NOW), issuesStripped: cache !== 'full' }, theme: mode, width: listWidth });
  await openOnIssues(page, [PROJECT], { mergedOpen: true });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{
    key: PROJECT, name: PROJECT, path: '/home/dev/Projects/overdeck', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'],
  }] }));
  await page.route('**/api/issues/resource-allocated*', (r) => r.fulfill({ json: ROWS.map(({ id, title, open: age, state, epic, taskTotals }) => ({
    issueId: id, title, projectName: PROJECT, branch: `feature/${id.toLowerCase()}`, status: 'idle', stateLabel: 'Todo', state: state.state, createdAt: at(NOW - age),
    agentStatus: null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [], ...(epic ? { epic } : {}), ...(taskTotals ? { taskTotals } : {}),
  })) }));
  await page.route('**/api/backlog/sequence*', (r) => r.fulfill({ json: {
    nodes: [...OLD, DATED].map(({ id, title }, index) => ({
      issueId: id, title, rank: index + 1, size: 'M', importance: 'medium', score: 90 - index, condition: 'ok', dependsOn: [], why: '', gate: 'auto', planning: 'planned',
      isEpic: false, inPipeline: false, hasPrd: true, ready: true, state: PIPELINE_STATE,
    })),
    edges: [], unranked: [], project: PROJECT, autoPickupBacklog: false,
  } }));
  await page.route('**/api/orders*', (r) => r.fulfill({ json: { books: [] } }));
  await page.route('**/api/pipeline/membership*', (r) => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (r) => r.fulfill({ json: [{
    id: 41, name: '20261227-a1b2', title: 'Fix the search', tmuxSession: 'conv-20261227-a1b2', status: 'active', cwd: '/home/dev/Projects/overdeck', issueId: null,
    createdAt: at(NOW - 6 * HOUR), endedAt: null, lastAttachedAt: null, lastActivityAt: at(NOW - 190 * 60_000), sessionAlive: true, isWorking: false,
    workedIssues: [{ issueId: WAITING.id, at: at(NOW - 4 * HOUR), by: 'commits' }],
  }] }));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/costs/summary*', (r) => r.fulfill({ json: { week: { totalCost: 0 }, today: { totalCost: 0 } } }));
  await page.route('**/api/sync-status', (r) => r.fulfill({ json: { banner: false } }));
  await pollStatusRoutes(page);
  await page.goto(`${dashboard.baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
}

const HOME = `/command-deck/${PROJECT}`;
const listRow = (page: Page, id: string) => page.locator(`[data-component="feature-item"][data-issue-id="${id}"]`);
const card = (page: Page) => page.locator('[data-component="issue-peek"]');

async function settled(page: Page): Promise<void> {
  for (const { id } of ROWS) await expect(listRow(page, id)).toBeVisible({ timeout: 30_000 });
  // The conversations are read: nothing more changes the words.
  await expect(listRow(page, WAITING.id).getByTestId('issue-state-words')).toHaveText(WAITING.words);
  await page.evaluate(() => document.fonts.ready);
}

interface Shown { id: string; text: string; open: string | null; time: string | null; box: { x: number; y: number; width: number; height: number } }
const shown = (page: Page): Promise<Shown[]> => page.locator('[data-component="feature-item"]').evaluateAll((all) => all.map((el) => {
  const { x, y, width, height } = el.getBoundingClientRect();
  return {
    id: el.getAttribute('data-issue-id')!, text: (el as HTMLElement).innerText,
    open: el.querySelector('[data-testid="issue-open-time"]')?.textContent ?? null,
    time: el.querySelector('[data-testid="issue-state-time"]')?.textContent ?? null,
    box: { x, y, width, height },
  };
}));

test('the rows are the same with the full cache, without its issues, and without a cache', async ({ browser }) => {
  const read = async (cache: Cache) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });
    const page = await context.newPage();
    await open(page, HOME, { cache });
    await settled(page);
    if (cache !== 'none') await expect(page.getByTestId('pipeline-row')).toHaveCount(4);
    const rows = await shown(page);
    const homeAge = await page.getByTestId('pipeline-row').evaluateAll((all) => all.map((el) => `${el.getAttribute('data-issue-id')} ${el.querySelector('[data-cell="age"]')?.textContent}`));
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
    return { rows, homeAge };
  };
  const full = await read('full');
  expect(full.rows).toHaveLength(ROWS.length);
  for (const { id, time, words } of ROWS) {
    const row = full.rows.find((entry) => entry.id === id)!;
    expect(row.time, id).toBe(time);
    expect(row.text, id).toContain(words);
    expect(row.open, id).toMatch(/^open \d+d \d+h$/);
  }
  expect(full.homeAge).toHaveLength(4);
  expect(full.homeAge.join()).not.toMatch(/ (,|$)/);

  const stripped = await read('without issues');
  expect(stripped).toEqual(full);

  const none = await read('none');
  const byId = new Map(none.rows.map((row) => [row.id, row]));
  for (const row of full.rows) {
    expect(byId.get(row.id)!.open, row.id).toBe(row.open);
    if (row.time === null) expect(byId.get(row.id)!.box.height, row.id).toBe(row.box.height);
  }
  for (const { text } of [...full.rows, ...stripped.rows, ...none.rows]) expect(text).not.toContain('not known');
});

test('a font that comes after the rows leaves them as high as one that is there at once (PAN-8355)', async ({ browser }) => {
  const read = async (late: boolean) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });
    const page = await context.newPage();
    let send = () => {};
    const held = new Promise<void>((resolve) => { send = resolve; });
    if (late) await page.route('**/fonts/GeistMono-Variable.woff2', async (r) => { await held; await r.continue(); });
    await open(page, HOME);
    for (const { id } of ROWS) await expect(listRow(page, id)).toBeVisible({ timeout: 30_000 });
    await expect(listRow(page, WAITING.id).getByTestId('issue-state-words')).toHaveText(WAITING.words);
    // The rows are drawn and have their first height before the font comes.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    if (late) {
      expect(await page.evaluate(() => document.fonts.check('12px "Geist Mono Variable"'))).toBe(false);
      send();
    }
    await settled(page);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const heights = (await shown(page)).map(({ id, box }) => `${id} ${box.height}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
    return heights;
  };
  expect(await read(true)).toEqual(await read(false));
});

/** What is wrong with the lines of words: a dot that begins a wrapped line, a dot that is missing, or a time outside its row. */
function dotProblems(): string[] {
  const found: string[] = [];
  const lines = [...document.querySelectorAll<HTMLElement>('[data-component="feature-item"] [data-component="issue-state-line"]')];
  if (lines.length === 0) found.push('no rows');
  for (const line of lines) {
    const name = line.closest('[data-issue-id]')!.getAttribute('data-issue-id');
    const clip = line.firstElementChild!;
    const left = clip.getBoundingClientRect().left;
    if (getComputedStyle(clip).overflowX !== 'clip') found.push(`${name}: nothing hides the dot`);
    const groups = [...clip.firstElementChild!.children];
    const top = groups[0]!.getBoundingClientRect().bottom;
    for (const group of groups.slice(1)) {
      const box = group.getBoundingClientRect();
      const begins = box.top >= top - 1 && box.left <= left;
      const dot = getComputedStyle(group, '::before').content.includes('·');
      // The dot is in the 8 px before the group's text.
      if (dot && box.left > left - 7.5 && box.left < left) found.push(`${name}: half a dot`);
      if (dot && !begins && box.left < left) found.push(`${name}: the dot is hidden`);
      if (begins && (group.textContent ?? '').startsWith('·')) found.push(`${name}: a line begins with the dot`);
      if (box.right > clip.getBoundingClientRect().right + 0.5) found.push(`${name}: a time leaves its row`);
    }
  }
  return found;
}

test('an old row is one line of words at the default width, and no line begins with the dot at 200 px', async ({ browser }) => {
  for (const listWidth of [undefined, 200]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });
    const page = await context.newPage();
    await open(page, HOME, { listWidth });
    await settled(page);
    expect(await page.evaluate(dotProblems)).toEqual([]);
    const lines = await Promise.all(OLD.map(({ id }) => listRow(page, id).locator('[data-component="issue-state-line"]').evaluate((line) => {
      const [words, times] = [...line.querySelectorAll('[data-testid="issue-state-words"], [data-testid="issue-open-time"]')].map((el) => el.getBoundingClientRect());
      const dot = getComputedStyle(line.querySelector('[data-testid="issue-open-time"]')!.parentElement!, '::before').content;
      return { oneLine: Math.abs(words!.bottom - times!.bottom) < 4 && line.getBoundingClientRect().height < 24, dot };
    })));
    expect(new Set(lines.map(({ dot }) => dot))).toEqual(new Set(['"·"']));
    expect(new Set(lines.map(({ oneLine }) => oneLine))).toEqual(new Set([listWidth === undefined]));
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
  }
});

test('the hover card says once that the time is not known, and why', async ({ page }) => {
  await open(page, HOME);
  await settled(page);
  await listRow(page, OLD[0]!.id).getByTestId('issue-state-words').hover();
  await expect(card(page).getByTestId('issue-times-summary')).toHaveText('Open 264d 5h. Time in the present step: not known. Overdeck did not record when it began.');
  expect((await card(page).innerText()).match(/not known/g)).toHaveLength(1);
  await page.screenshot({ path: `${PICTURES}/card.png`, clip: { x: 0, y: 0, width: 900, height: 1000 } });
});

test('Home counts a finished parent from its last closed part', async ({ page }) => {
  await open(page, HOME);
  await settled(page);
  const line = (id: string) => page.locator(`[data-testid="pipeline-row"][data-issue-id="${id}"]`);
  await expect(line(PARENT.id)).toContainText('Planned, not started: all child tickets are closed');
  await expect(line(PARENT.id).getByTestId('issue-state-time')).toHaveText('1d 6h');
  await expect(line(WAITING.id).getByTestId('issue-state-time')).toHaveText(WAITING.time!);
  await expect(page.getByTestId('backlog-row').first()).toBeVisible();
  await expect(page.locator('main, body').first()).not.toContainText('not known');
  await page.screenshot({ path: `${PICTURES}/home.png` });
});

for (const mode of ['light', 'dark'] as const) {
  for (const listWidth of [undefined, 200]) {
    test(`the left list, ${listWidth ?? 'default'} width, ${mode}`, async ({ page }) => {
      const height = listWidth ? 1300 : 1000; // Every row is in the picture.
      await page.setViewportSize({ width: 1440, height });
      await open(page, HOME, { mode, listWidth });
      await settled(page);
      await page.screenshot({ path: `${PICTURES}/list-${listWidth ? `${listWidth}px` : 'default'}-${mode}.png`, clip: { x: 0, y: 0, width: listWidth ? 420 : 560, height } });
    });
  }
}

test.describe('the phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('leaves the time out of its rows, and names it in the sheet', async ({ page }) => {
    await open(page, '/m/pipeline');
    const line = page.locator(`[data-issue-id="${OLD[0]!.id}"]`);
    await expect(line.getByTestId('issue-state-words')).toHaveText('Planned, not started', { timeout: 30_000 });
    await expect(page.getByLabel('Pipeline')).not.toContainText('not known');
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${PICTURES}/phone.png`, fullPage: true });
    await line.tap();
    const state = page.getByTestId('mobile-issue-state');
    await expect(state.getByTestId('issue-times-summary')).toHaveText('Open 264d 5h. Overdeck did not record when the present step began.');
    await expect(state.locator('tr[data-step="start"]')).toContainText('not known');
  });
});
