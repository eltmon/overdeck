/**
 * PAN-8285: the rows of Backlog and of Project Home keep their place while the page reads. Each answer comes last once, on a second and on a
 * first visit, and the tops of all rows on the screen are read before and after it. Pictures go to
 * docs/screenshots/pan-8285/.
 *
 * On an isolated dashboard with a browser context of its own. `npm run build` first. PAN8285_NUMBERS=1 prints the moves
 * instead of testing them, for a build of main.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { expectStill, holdAnswers, topsOf, type Answer, type HeldPage } from './fixtures/held-page.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

test.describe.configure({ mode: 'parallel' });
test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8285');
const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const HOUR = 60 * 60_000;
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const PROJECT = 'overdeck';

const pr = (number: number, reviewState: string) => ({ url: `https://github.test/pull/${number}`, number, reviewState, checks: 'green', mergeable: true });
/** In the pipeline, by what the server derives. PAN-14 has no agent since three days, which only the session trees say. */
const RUNNING = [
  { id: 'PAN-11', title: 'Keep the merge queue moving while one shard retries', state: { state: 'working', agentLive: true } },
  { id: 'PAN-12', title: 'Show the size of a download before it starts', state: { state: 'in-review', pr: pr(12, 'none') } },
  { id: 'PAN-13', title: 'Sort the project list by name', state: { state: 'ready', pr: { ...pr(13, 'approved'), approvedAtHead: true } } },
  { id: 'PAN-14', title: 'Retry the merge train after a red required check', state: { state: 'working', updatedAt: ago(72) } },
];
/** In the backlog. A conversation builds PAN-21, which only the list of conversations says. */
const WAITING = [
  { id: 'PAN-21', title: 'Remember the last open project', released: false },
  { id: 'PAN-22', title: 'Group the release notes by area', released: true },
  { id: 'PAN-23', title: 'Open a conversation without loading its whole transcript', released: true },
  { id: 'PAN-24', title: 'Explain why a conversation is waiting', released: false },
  { id: 'PAN-25', title: 'Move the shared login to the new provider', released: false },
  { id: 'PAN-26', title: 'Give every webhook consumer its own retry queue', released: false },
];
const BUILT = 'PAN-21';
const ALL = [...RUNNING, ...WAITING];

const node = ({ id, title }: { id: string; title: string }, rank: number, released: boolean) => ({
  issueId: id, title, rank, place: released ? rank : null, line: released ? rank : null, wait: null, frees: [], blockers: [], heldZones: [], size: 'M', importance: 'medium', score: 90 - rank,
  condition: 'ok', dependsOn: [], effectiveZones: [], suggestedZones: [], why: '', gate: 'auto', planning: 'planned', isEpic: false, inPipeline: false, hasPrd: false, ready: true,
  state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released, objection: false, epic: false, gate: 'auto' },
});
const SEQUENCE = {
  nodes: ALL.map((issue, index) => node(issue, index + 1, 'released' in issue ? issue.released : true)),
  edges: [], zones: [], unranked: [], project: PROJECT, autoPickupBacklog: false, slots: { inUse: 1, free: 3 },
};
const SNAPSHOT = {
  sequence: 1, timestamp: new Date(NOW).toISOString(), specialists: [], backendPanes: [], agents: [],
  derivedIssueStates: [...RUNNING.map(({ id, state }) => ({ issueId: id, ...state })), ...WAITING.map(({ id }) => ({ issueId: id, state: 'planned' }))],
  issues: ALL.map(({ id, title }) => ({
    id, identifier: id, title, createdAt: ago(200), updatedAt: ago(5), status: 'Todo', state: 'todo', priority: 3, labels: [], url: `https://github.test/issues/${id.slice(4)}`, source: 'github',
  })),
};
const FEATURES = ALL.map(({ id, title }) => ({
  issueId: id, title, projectName: PROJECT, branch: `feature/${id.toLowerCase()}`, status: 'idle', stateLabel: 'Todo', createdAt: ago(200),
  agentStatus: null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [],
}));
const session = (id: string, presence: string, hours: number) => ({
  issueId: id, sessions: [{ type: 'work', sessionId: `agent-${id.toLowerCase()}`, model: 'claude-opus-5-5', startedAt: ago(hours), ...(presence === 'ended' ? { endedAt: ago(hours) } : {}), duration: 300, presence, status: presence === 'ended' ? 'stopped' : 'running' }],
});
const CONVERSATIONS = [{
  id: 41, name: '20261231-0041', title: 'Page the chat', tmuxSession: 'conv-20261231-0041', status: 'active', cwd: '/home/dev/Projects/overdeck', issueId: null,
  createdAt: ago(6), endedAt: null, lastAttachedAt: null, lastActivityAt: ago(0.1), sessionAlive: true, isWorking: true, workedIssues: [{ issueId: BUILT, at: ago(1), by: 'commits' }],
}];

type Name = 'conversations' | 'session trees' | 'project list' | 'sequence' | 'snapshot';

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const open = (page: Page, theme: 'light' | 'dark' = 'light'): Promise<HeldPage<Name>> => openWith<never>(page, {} as Record<never, Answer>, theme);

async function openWith<More extends string>(page: Page, more: Record<More, Answer>, theme: 'light' | 'dark'): Promise<HeldPage<Name | More>> {
  await page.clock.setFixedTime(new Date(NOW));
  await page.addInitScript(({ cache, look }) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
    localStorage.setItem('overdeck.ui.theme', look);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { cache: { data: SNAPSHOT, timestamp: SNAPSHOT.timestamp, issuesStripped: false }, look: theme });
  const fixed: readonly (readonly [string, unknown])[] = [
    ['**/api/registered-projects', [{ key: PROJECT, name: PROJECT, path: '/home/dev/Projects/overdeck', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'] }]],
    ['**/api/orders*', { books: [] }],
    ['**/api/backlog/sequencer-status*', { running: false, total: 0, processed: 0, startedAt: null }],
    ['**/api/conversations/pending-input', []],
    ['**/api/sync-status', { needed: false, banner: false }],
    // The isolated dashboard would answer with the costs of this computer.
    ['**/api/costs/summary*', { week: { totalCost: 12 }, today: { totalCost: 3 } }],
  ];
  for (const [address, json] of fixed) await page.route(address, (route) => route.fulfill({ json }));
  await pollStatusRoutes(page);
  const answers: Record<Name, Answer> = {
    conversations: { url: /\/api\/conversations(\?|$)/, body: CONVERSATIONS },
    'session trees': { url: /\/api\/session-trees(\?|$)/, body: { trees: [{ projectKey: PROJECT, features: [session('PAN-11', 'active', 1), session('PAN-14', 'ended', 72)] }] } },
    'project list': { url: /\/api\/issues\/resource-allocated(\?|$)/, body: FEATURES },
    sequence: { url: /\/api\/backlog\/sequence(\?|$)/, body: SEQUENCE },
    snapshot: { snapshot: SNAPSHOT },
  };
  return holdAnswers<Name | More>(page, { ...answers, ...more });
}

const address = () => `${dashboard.baseUrl}/backlog`;
const ROWS = '[data-testid="pipeline-row"], [data-testid="backlog-row"]';
const row = (page: Page, id: string) => page.locator(`:is(${ROWS})[data-issue-id="${id}"]`);
const lane = (page: Page, key: string) => page.locator(`[data-phase-group="${key}"]`);
const tops = (page: Page) => topsOf(page, ROWS, 'data-issue-id');
/** The lanes, also those whose rows are above or below the screen. */
const laneTops = (page: Page) => topsOf(page, '[data-phase-group]', 'data-phase-group');
const changes = (page: Page) => page.getByTestId('list-changes');

/** Everything is read and stands in its true group. */
async function settled(page: Page): Promise<void> {
  await expect(lane(page, 'building').locator(`[data-issue-id="${BUILT}"]`)).toBeVisible({ timeout: 30_000 });
  await expect(lane(page, 'stalled').locator('[data-issue-id="PAN-14"]')).toBeVisible();
  await expect(page.getByTestId('backlog-row')).toHaveCount(WAITING.length - 1);
  await page.evaluate(() => document.fonts.ready);
}

for (const [last, width] of [['conversations', 1440], ['conversations', 390], ['session trees', 1440], ['project list', 1440], ['sequence', 1440]] as const) {
  test(`on a second visit no row moves when the ${last} come last, at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const held = await open(page);
    await held.load(address(), []);
    await settled(page);
    const after = await tops(page);
    await held.load(address(), [last]);
    if (last !== 'sequence') await expect(page.getByTestId('backlog-row').first()).toBeVisible({ timeout: 30_000 });
    // All that is known is drawn: only the sequence brings the rows of the backlog. The lanes do not wait for it (PAN-8573).
    for (const { id } of last === 'sequence' ? RUNNING : ALL) await expect(row(page, id)).toHaveCount(1, { timeout: 30_000 });
    if (last === 'sequence') for (const { id, title } of RUNNING) await expect(row(page, id)).toContainText(title);
    await page.evaluate(() => document.fonts.ready);
    if (last === 'sequence' && !process.env.PAN8285_NUMBERS) await expect(page.locator('[data-phase-group]')).toHaveCount(4);
    const before = await tops(page);
    const lanesBefore = await laneTops(page);
    await held.release(last);
    await settled(page);
    await expect(changes(page)).toHaveCount(0);
    if (last === 'sequence') {
      expectStill(lanesBefore, await laneTops(page), `/backlog, second visit, lanes, ${last} last, ${width} px`);
      expect(await tops(page)).toEqual(after);
    } else expectStill(before, await tops(page), `/backlog, second visit, ${last} last, ${width} px`);
  });
}

for (const last of ['conversations', 'session trees'] as const) {
  test(`on a first visit no row moves under the mouse when the ${last} come last, and the click hits its issue`, async ({ page }) => {
    const held = await open(page);
    await held.load(address(), [last]);
    await expect(page.getByTestId('backlog-row').first()).toBeVisible({ timeout: 30_000 });
    for (const { id } of ALL) await expect(row(page, id)).toHaveCount(1);
    await page.evaluate(() => document.fonts.ready);
    await row(page, 'PAN-24').locator('[data-cell="title"] a').hover();
    const before = await tops(page);
    await held.release(last);
    // Without the conversations nobody knows that PAN-14 has no agent either.
    if (process.env.PAN8285_NUMBERS) await settled(page);
    else await expect(changes(page)).toHaveText(last === 'conversations' ? '2 changes · Show' : '1 change · Show');
    expectStill(before, await tops(page), `/backlog, first visit, ${last} last`);
    if (process.env.PAN8285_NUMBERS) return;
    if (last === 'conversations') {
      // It is being built, so nothing here may start it again.
      await expect(row(page, BUILT)).toContainText('Building');
      await expect(row(page, BUILT)).not.toContainText('not released');
      await expect(row(page, BUILT).getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
    }

    // The mouse has not moved since before the answer.
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.getByTestId('issue-drawer')).toHaveAccessibleName('Issue PAN-24');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('issue-drawer')).toBeHidden();
    await page.mouse.move(0, 0);
    await settled(page);
    await expect(changes(page)).toHaveCount(0);
  });
}

/** The number in the header of each lane and on each chip but "All". */
const counts = (page: Page) => page.evaluate(() => ({
  lanes: [...document.querySelectorAll('[data-phase-group] > :first-child')].map((head) => Number(head.textContent!.split('· ')[1])),
  chips: [...document.querySelectorAll('[data-testid^="backlog-chip-"]:not([data-testid$="-all"]):not([data-testid$="-you"]) > span:last-child')].map((chip) => Number(chip.textContent)),
}));
const total = (numbers: number[]) => numbers.reduce((sum, number) => sum + number, 0);

test('an issue that started since the last visit is one row and one count, and moves with the step', async ({ page }) => {
  const held = await open(page);
  held.say('conversations', []);
  await held.load(address(), []);
  await expect(lane(page, 'stalled').locator('[data-issue-id="PAN-14"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('backlog-row')).toHaveCount(WAITING.length);

  held.say('conversations', CONVERSATIONS);
  await held.load(address(), ['snapshot']);
  await expect(row(page, BUILT)).toContainText('Building', { timeout: 30_000 });
  await expect(page.locator(`[data-testid="backlog-row"][data-issue-id="${BUILT}"]`)).toHaveCount(1);
  for (const { id } of ALL) await expect(row(page, id)).toHaveCount(1);
  const { lanes, chips } = await counts(page);
  expect(total(lanes)).toBe(RUNNING.length);
  expect(total(chips)).toBe(WAITING.length);
  await expect(page.locator('[data-fact="lanes"]')).toContainText('4 in progress');
  await expect(changes(page)).toHaveCount(0);

  await held.release('snapshot');
  await settled(page);
  await expect(page.locator('[data-fact="lanes"]')).toContainText('5 in progress');
  await expect(row(page, BUILT)).toHaveCount(1);
});

test('after the step an agent that starts moves its row, as before', async ({ page }) => {
  const held = await open(page);
  await held.load(address(), []);
  await settled(page);
  await row(page, 'PAN-23').hover();
  await held.news('issue_state.changed', { issueState: { issueId: 'PAN-25', state: 'working', agentLive: true } });
  await expect(lane(page, 'building').locator('[data-issue-id="PAN-25"]')).toBeVisible();
  await expect(changes(page)).toHaveCount(0);
});

test('a press on the button shows the true groups at once', async ({ page }) => {
  const held = await open(page);
  await held.load(address(), ['conversations']);
  await expect(page.getByTestId('backlog-row')).toHaveCount(WAITING.length, { timeout: 30_000 });
  await row(page, 'PAN-24').hover();
  await held.release('conversations');
  await changes(page).click();
  await expect(changes(page)).toHaveCount(0);
  await settled(page);
});

for (const theme of ['light', 'dark'] as const) {
  test(`pictures of Backlog, ${theme}`, async ({ page }) => {
    const held = await open(page, theme);
    const shot = (name: string) => page.screenshot({ path: path.join(PICTURES, `backlog-${name}-${theme}.png`), animations: 'disabled' });
    await held.load(address(), []);
    await settled(page);
    await held.load(address(), ['conversations']);
    await expect(page.getByTestId('backlog-row')).toHaveCount(WAITING.length - 1, { timeout: 30_000 });
    await shot('held');
    // A first visit has no memory.
    await page.evaluate(() => localStorage.removeItem('overdeck.list-places'));
    await held.load(address(), ['conversations']);
    await expect(page.getByTestId('backlog-row')).toHaveCount(WAITING.length, { timeout: 30_000 });
    await row(page, 'PAN-24').hover();
    await held.release('conversations');
    await expect(changes(page)).toBeVisible();
    await shot('changes');
    await page.mouse.move(0, 0);
    await settled(page);
    await shot('after');
  });
}

// ─── Project Home ────────────────────────────────────────────────────────────

const decision = (id: string, title: string) => ({
  key: `decision:@env/${id}`, kind: 'decision', projectKey: PROJECT, title, ask: 'Question waiting', since: ago(1),
  decision: { id: `@env/${id}`, source: 'conversation', label: title, kinds: ['askUserQuestion'], since: ago(1), blocking: true, remote: true, machineLabel: 'laptop' },
});
const needsYou = (...list: object[]) => ({ revision: 1, unanswered: [], ages: {}, feeds: { pendingInput: [], agentRequests: { requests: [] }, questions: { questions: [], endedIds: [] }, fleet: { machines: [], unreachable: [] } }, list });
const RELEASE = decision('a', 'Release the fix today');
const LIMIT = decision('b', 'Raise the limit of the test shards');
const NEWS = { asOf: NOW, projects: [{
  key: PROJECT, repositories: ['eltmon/overdeck'], quietMain: false, since: { lookedAtMs: NOW - 3 * HOUR, seenToMs: NOW - 3 * HOUR }, seenToMs: NOW,
  merges: { count: 2, atLeast: false, knownFromMs: null, href: 'https://github.test/merged' }, reviews: { count: 1, href: 'https://github.test/pull/7' }, unread: [],
}] };
const TRAIN = { masterEnabled: true, projects: [{ projectKey: PROJECT, projectName: PROJECT, enabled: true, cars: [], strikes: [], batches: [], recent: [], notices: ['The next batch waits for main.'] }] };
const openHome = (page: Page, theme: 'light' | 'dark' = 'light') => openWith<'feeds' | 'news' | 'merge train'>(page, {
  'merge train': { url: /\/api\/merge-train\/board(\?|$)/, body: TRAIN },
  feeds: { url: /\/api\/needs-you\/feeds(\?|$)/, body: needsYou(RELEASE) },
  news: { url: /\/api\/registered-projects\/news(\?|$)/, body: NEWS },
}, theme);
const home = () => `${dashboard.baseUrl}/command-deck/${PROJECT}`;
const panel = (page: Page) => page.getByTestId('project-home').getByRole('region', { name: 'Needs you' });

async function homeSettled(page: Page, rows = 1): Promise<void> {
  await settled(page);
  await expect(panel(page).getByTestId('needs-you-row')).toHaveCount(rows);
  await expect(page.getByTestId('project-news')).toBeVisible();
  await expect(page.getByTestId('merge-train-line')).toContainText('Merge train on');
  await expect(changes(page)).toHaveCount(0);
}
/** All that is known is drawn. */
async function homeDrawn(page: Page): Promise<void> {
  await expect(page.getByTestId('backlog-row').first()).toBeVisible({ timeout: 30_000 });
  for (const { id } of ALL) await expect(row(page, id)).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
}

for (const last of ['conversations', 'session trees', 'news', 'feeds', 'merge train'] as const) {
  test(`Project Home: on a second visit no row moves when the ${last} come last`, async ({ page }) => {
    // High enough for the rows of the backlog, which stand below all that can come late.
    await page.setViewportSize({ width: 1440, height: 1500 });
    const held = await openHome(page);
    await held.load(home(), []);
    await homeSettled(page);
    await held.load(home(), [last]);
    await homeDrawn(page);
    const before = await tops(page);
    await held.release(last);
    await homeSettled(page);
    expectStill(before, await tops(page), `/command-deck, second visit, ${last} last`);
  });
}

test('Project Home: without the project list it draws no row, and then each one at its place', async ({ page }) => {
  const held = await openHome(page);
  await held.load(home(), []);
  await homeSettled(page);
  const after = await tops(page);
  await held.load(home(), ['project list']);
  await expect(page.getByRole('status').filter({ hasText: 'Loading project…' })).toBeVisible();
  await expect(page.locator(ROWS)).toHaveCount(0);
  await held.release('project list');
  await homeSettled(page);
  expectStill(after, await tops(page), '/command-deck, project list last');
});

for (const last of ['conversations', 'feeds', 'merge train'] as const) {
  test(`Project Home: on a first visit no row moves under the mouse when the ${last} come last, and the click hits its issue`, async ({ page }) => {
    const held = await openHome(page);
    await held.load(home(), [last]);
    await homeDrawn(page);
    await row(page, 'PAN-22').locator('[data-cell="title"] a').hover();
    const before = await tops(page);
    await held.release(last);
    if (process.env.PAN8285_NUMBERS) await homeSettled(page);
    else await expect(changes(page)).toBeVisible();
    expectStill(before, await tops(page), `/command-deck, first visit, ${last} last`);
    if (process.env.PAN8285_NUMBERS) return;
    if (last === 'conversations') {
      await expect(row(page, BUILT)).toContainText('Building');
      await expect(row(page, BUILT).getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
    }
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.getByTestId('issue-drawer')).toHaveAccessibleName('Issue PAN-22');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('issue-drawer')).toBeHidden();
    await page.mouse.move(0, 0);
    await homeSettled(page);
  });
}

test('Project Home: a Needs you panel with another number of rows waits for the step', async ({ page }) => {
  const held = await openHome(page);
  await held.load(home(), []);
  await homeSettled(page);
  held.say('feeds', needsYou(RELEASE, LIMIT));
  await held.load(home(), ['feeds']);
  await homeDrawn(page);
  await row(page, 'PAN-22').hover();
  const before = await tops(page);
  await held.release('feeds');
  await expect(changes(page)).toHaveText('1 change · Show');
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByTestId('needs-you-waiting')).toHaveText('2 questions wait for you · Show');
  expectStill(before, await tops(page), '/command-deck, another panel');
  await changes(page).click();
  await homeSettled(page, 2);
});

for (const theme of ['light', 'dark'] as const) {
  test(`pictures of Project Home, ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1150 });
    const held = await openHome(page, theme);
    const shot = (name: string) => page.screenshot({ path: path.join(PICTURES, `project-home-${name}-${theme}.png`), animations: 'disabled' });
    await held.load(home(), []);
    await homeSettled(page);
    await held.load(home(), ['conversations', 'feeds']);
    await homeDrawn(page);
    await shot('held');
    // A first visit has no memory.
    await page.evaluate(() => localStorage.removeItem('overdeck.list-places'));
    await held.load(home(), ['conversations', 'feeds', 'news', 'merge train']);
    await homeDrawn(page);
    await row(page, 'PAN-22').hover();
    for (const answer of ['conversations', 'feeds', 'news', 'merge train'] as const) await held.release(answer);
    // The news line, the panel, the merge train, the issue that is being built, and the one without an agent.
    await expect(changes(page)).toHaveText('5 changes · Show');
    await shot('changes');
    await page.mouse.move(0, 0);
    await homeSettled(page);
    await shot('after');
  });
}
