/**
 * PAN-8285: the rows of Home keep their place while the page reads. Each answer comes last once, on a second and on a
 * first visit, and the tops of all rows on the screen are read before and after it. Pictures go to
 * docs/screenshots/pan-8285/.
 *
 * On an isolated dashboard with a browser context of its own. `npm run build` first. PAN8285_NUMBERS=1 prints the moves
 * instead of testing them, for a build of main.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { expectStill, holdAnswers, type HeldPage } from './fixtures/held-page.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

test.describe.configure({ mode: 'parallel' });
test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 1700 }, timezoneId: 'UTC' });

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8285');
const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const PROJECT = 'overdeck';
const SOON = { timeout: 15_000 };

const pr = (number: number, reviewState = 'approved') => ({ url: `https://github.test/pull/${number}`, number, state: 'open', reviewState, checks: 'green', mergeable: true });
interface Seed { id: string; title: string; issue?: object; derived: object; agent?: object; permission?: object }
const SORTED: Seed = { id: 'PAN-13', title: 'Sort the project list by name', issue: { state: 'in_review' }, derived: { state: 'ready', pr: pr(13) } };
const ISSUES: Seed[] = [
  { id: 'PAN-12', title: 'Show the size of a download before it starts', issue: { state: 'in_review' }, derived: { state: 'ready', pr: pr(12) } },
  SORTED,
  { id: 'PAN-14', title: 'Remember the last open project', issue: { hasPlan: true }, derived: { state: 'planned' } },
  { id: 'PAN-15', title: 'Keep the merge queue moving while one shard retries', issue: { state: 'in_progress' }, derived: { state: 'working' }, agent: { status: 'running' } },
  { id: 'PAN-16', title: 'Group the release notes by area', issue: { state: 'in_progress' }, derived: { state: 'working' }, agent: { status: 'running' } },
  { id: 'PAN-17', title: 'Move the public API docs into their own repository', issue: { state: 'done', status: 'Done' }, derived: { state: 'merged', pr: pr(17) }, agent: { status: 'stopped', lastActivity: ago(600) } },
];
/** The same issue, in work again. */
const REOPENED: Seed = { ...SORTED, issue: { state: 'in_progress' }, derived: { state: 'working' }, agent: { status: 'running' } };

function snapshotOf(issues: readonly Seed[]) {
  const agents = issues.flatMap(({ id, agent }) => (agent ? [{
    id: `agent-${id.toLowerCase()}`, issueId: id, role: 'work', runtime: 'claude-code', model: 'claude-opus-5-5', startedAt: ago(40), lastActivity: ago(1), ...agent,
  }] : []));
  return {
    sequence: 1, timestamp: ago(0), specialists: [], agents,
    channelPermissionRequests: issues.flatMap(({ permission }) => permission ?? []),
    backendPanes: agents.filter(({ status }: { status?: string }) => status === 'running').map(({ id, issueId }) => ({ id: `pane-${id}`, issue: issueId, role: 'work', harness: 'claude-code', model: 'claude-opus-5-5', state: 'working' })),
    derivedIssueStates: issues.map(({ id, derived }) => ({ issueId: id, ...derived })),
    issues: issues.map(({ id, title, issue }) => ({
      id, identifier: id, title, createdAt: ago(3000), updatedAt: ago(5), status: 'Todo', state: 'todo', priority: 3, labels: [], url: `https://github.test/issues/${id.slice(4)}`, source: 'github', ...issue,
    })),
  };
}

const CONVERSATION = { id: 41, name: '20261231-0041', title: 'Page the chat', tmuxSession: 'conv-20261231-0041', status: 'active', cwd: '/home/dev/Projects/overdeck', issueId: null, createdAt: ago(300), endedAt: null, lastAttachedAt: null, lastActivityAt: ago(6), sessionAlive: true, isWorking: true, workedIssues: [{ issueId: 'PAN-14', at: ago(60), by: 'commits' }] };
/** The list of "Needs you" as the server sends it: PAN-16 asks something, and a decision without an issue. */
const QUESTION = 'Group the 14 fixes by area, or list them by date?';
const ASKS = {
  key: 'issue:PAN-16', kind: 'pending-input', title: 'PAN-16', ask: QUESTION, issueId: 'PAN-16', since: ago(8),
  subjects: [{
    agentId: '20261231-0041', source: 'conversation', conversationTitle: 'Page the chat', issueId: 'PAN-16', kinds: ['askUserQuestion'], permissionRequestIds: [], since: ago(8),
    pendingAskUserQuestion: { toolUseId: 'tu-16', askedAt: ago(8), questions: [{ question: QUESTION, options: [] }] },
  }],
};
const DECISION = {
  key: 'decision:@env/z', kind: 'decision', title: 'Release the fix today', ask: 'Question waiting', since: ago(20),
  decision: { id: '@env/z', source: 'conversation', label: 'Release the fix today', kinds: ['askUserQuestion'], since: ago(20), blocking: true, remote: true, machineLabel: 'laptop' },
};
const needsYou = (...list: object[]) => ({ revision: 1, unanswered: [], ages: {}, feeds: { pendingInput: [], agentRequests: { requests: [] }, questions: { questions: [], endedIds: [] }, fleet: { machines: [], unreachable: [] } }, list });
const NEWS = { asOf: NOW, projects: [{
  key: PROJECT, repositories: ['eltmon/overdeck'], quietMain: false, since: { lookedAtMs: NOW - 9e6, seenToMs: NOW - 9e6 }, seenToMs: NOW,
  merges: { count: 2, atLeast: false, knownFromMs: null, href: 'https://github.test/merged' }, reviews: { count: 1, href: 'https://github.test/pull/7' }, unread: [],
}] };
const NO_NEWS = { asOf: NOW, projects: [] };
const PREREQUISITES = {
  platform: 'linux', allRequiredFound: true, checks: [], auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null }, memory: { availableGb: 31.2, warnGb: 4, low: false },
};

type Name = 'snapshot' | 'feeds' | 'news' | 'conversations' | 'session trees' | 'settings';

let dashboard: IsolatedDashboard;
/** The settings of the isolated dashboard, with a model for new conversations. */
let settings: { models: object };
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  const own = await (await fetch(`${dashboard.baseUrl}/api/settings`)).json() as typeof settings;
  settings = { ...own, models: { ...own.models, default_conversation_model: 'claude-opus-5-5' } };
});
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const NEXT = 'pan-8285-next';
const cacheOf = (issues: readonly Seed[]) => ({ data: snapshotOf(issues), timestamp: ago(0), issuesStripped: false });

async function open(page: Page, theme: 'light' | 'dark' = 'light'): Promise<HeldPage<Name>> {
  await page.clock.setFixedTime(new Date(NOW));
  await page.addInitScript(({ cache, look, next }) => {
    localStorage.setItem('pan-snapshot-cache-v1', localStorage.getItem(next) ?? JSON.stringify(cache));
    localStorage.setItem('overdeck.ui.theme', look);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { cache: cacheOf(ISSUES), look: theme, next: NEXT });
  const fixed: readonly (readonly [string, unknown])[] = [
    ['**/api/registered-projects', [{ key: PROJECT, name: PROJECT, path: '/home/dev/Projects/overdeck', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'], linearTeam: 'PAN' }]],
    ['**/api/issues/resource-allocated*', []],
    ['**/api/prerequisites*', PREREQUISITES],
    ['**/api/conversations/pending-input', []],
    ['**/api/questions', { questions: [], endedIds: [] }],
    ['**/api/sync-status', { needed: false, banner: false }],
    ['**/api/settings/conversation-search/status', { enabled: false }],
  ];
  for (const [address, json] of fixed) await page.route(address, (route) => (route.request().method() === 'GET' ? route.fulfill({ json }) : route.fallback()));
  await pollStatusRoutes(page);
  return holdAnswers<Name>(page, {
    snapshot: { snapshot: snapshotOf(ISSUES) },
    feeds: { url: /\/api\/needs-you\/feeds(\?|$)/, body: needsYou(ASKS, DECISION) },
    news: { url: /\/api\/registered-projects\/news(\?|$)/, body: NEWS },
    conversations: { url: /\/api\/conversations(\?|$)/, body: [CONVERSATION] },
    'session trees': { url: /\/api\/session-trees(\?|$)/, body: { trees: [{ projectKey: PROJECT, features: [] }] } },
    settings: { url: /\/api\/settings(\?|$)/, body: settings },
  });
}

const address = () => `${dashboard.baseUrl}/`;
const section = (page: Page, id: 'project-news' | 'needs' | 'ready' | 'working' | 'finished') => page.locator(`#home-${id}`);
const titleOf = (id: string) => ISSUES.find((issue) => issue.id === id)!.title;
const link = (page: Page, id: string) => page.locator('[data-component="home-page"]').getByRole('link', { name: titleOf(id), exact: true });
const changes = (page: Page) => page.getByTestId('list-changes');
const count = (page: Page, id: 'needs-you' | 'working') => page.getByTestId(`home-status-${id}`).locator('b');
/** The tops of the rows by the title in them. A blank place says nothing and is no row yet. */
const tops = (page: Page): Promise<Record<string, number>> => page.evaluate((titles) => {
  const found: Record<string, number> = {};
  for (const row of document.querySelectorAll('[data-component="home-page"] .list-row, [data-testid^="home-news-"]')) {
    const { top, bottom, height } = row.getBoundingClientRect();
    if (height > 0 && bottom > 0 && top < window.innerHeight) found[titles.find((title) => row.textContent!.includes(title)) ?? row.textContent!] = top;
  }
  return found;
}, [...ISSUES.map(({ title }) => title), DECISION.title, PROJECT]);

/** Everything is read and stands in its true group. */
async function settled(page: Page, { needs = 2, news = true, working = 1 } = {}): Promise<void> {
  await expect(count(page, 'needs-you')).toHaveText(String(needs), SOON);
  await expect(count(page, 'working')).toHaveText(String(working));
  await expect(page.getByTestId('home-needs-you-row')).toHaveCount(needs);
  await expect(section(page, 'project-news')).toHaveCount(news ? 1 : 0);
  await expect(section(page, 'finished').locator('.list-row')).toHaveCount(1);
  await expect(changes(page)).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
}
/** What the browser's cache holds is drawn. */
async function cached(page: Page): Promise<void> {
  await expect(link(page, 'PAN-12')).toBeVisible(SOON);
  await expect(link(page, 'PAN-17')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

const LAST: readonly (readonly [string, readonly Name[], number])[] = [
  ['snapshot', ['snapshot'], 1440], ['feeds', ['feeds'], 1440], ['feeds', ['feeds'], 390], ['news', ['news'], 1440],
  ['conversations and session trees', ['conversations', 'session trees'], 1440],
];
for (const [name, last, width] of LAST) {
  test(`on a second visit no row moves when the ${name} come last, at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1700 });
    const held = await open(page);
    await held.load(address(), []);
    await settled(page);
    await held.load(address(), last);
    await cached(page);
    if (!last.includes('feeds') && !last.includes('snapshot')) await expect(page.getByTestId('home-needs-you-row')).toHaveCount(2, SOON);
    const before = await tops(page);
    for (const answer of last) await held.release(answer);
    await settled(page);
    expectStill(before, await tops(page), `/, second visit, ${name} last, ${width} px`);
  });
}

for (const last of ['feeds', 'news'] as const) {
  test(`on a first visit no row moves under the mouse when the ${last} come last, and the click hits its issue`, async ({ page }) => {
    const held = await open(page);
    await held.load(address(), [last]);
    await cached(page);
    if (last === 'news') await expect(page.getByTestId('home-needs-you-row').or(changes(page)).first()).toBeVisible(SOON);
    await link(page, 'PAN-12').hover();
    const before = await tops(page);
    await held.release(last);
    if (process.env.PAN8285_NUMBERS) await settled(page);
    // The two items of "Needs you" and the news: none was there at the first draw.
    else await expect(changes(page)).toHaveText('3 changes · Show');
    expectStill(before, await tops(page), `/, first visit, ${last} last`);
    if (process.env.PAN8285_NUMBERS) return;
    // The mouse has not moved since before the answer.
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.getByTestId('issue-drawer')).toHaveAccessibleName('Issue PAN-12');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('issue-drawer')).toBeHidden();
    await page.mouse.move(0, 0);
    await settled(page);
  });
}

test('an issue that left Ready to merge shows its true word and only Open there, until the step', async ({ page }) => {
  const held = await open(page);
  await held.load(address(), []);
  await settled(page);
  const now = ISSUES.map((issue) => (issue.id === REOPENED.id ? REOPENED : issue));
  held.say('snapshot', snapshotOf(now));
  await page.evaluate(([key, cache]) => localStorage.setItem(key!, cache!), [NEXT, JSON.stringify(cacheOf(now))]);
  await held.load(address(), ['feeds']);
  await cached(page);
  const moved = section(page, 'ready').locator('.list-row').filter({ hasText: REOPENED.title });
  await expect(moved).toContainText('Building');
  await expect(moved.getByRole('button')).toHaveText(['Open']);
  await expect(link(page, REOPENED.id)).toHaveCount(1);
  await expect(section(page, 'ready').getByRole('button', { name: 'Merge to main' })).toHaveCount(1);
  await held.release('feeds');
  await settled(page, { working: 2 });
  await expect(section(page, 'working').locator('.list-row').filter({ hasText: REOPENED.title })).toHaveCount(1);
  await expect(link(page, REOPENED.id)).toHaveCount(1);
});

const needsCount = (page: Page) => section(page, 'needs').getByRole('heading').locator('xpath=following-sibling::span');
const waiting = (page: Page) => page.getByTestId('needs-you-waiting');

test('two new questions under the mouse: the true number at once and one line in the room that is there', async ({ page }) => {
  const held = await open(page);
  held.say('feeds', needsYou());
  await held.load(address(), []);
  await settled(page, { needs: 0, working: 2 });
  held.say('feeds', needsYou(ASKS, DECISION));
  await held.load(address(), ['feeds']);
  await cached(page);
  await link(page, 'PAN-12').hover();
  const before = await tops(page);
  await held.release('feeds');
  if (process.env.PAN8285_NUMBERS) await settled(page);
  expectStill(before, await tops(page), '/, second visit, two new questions');
  if (process.env.PAN8285_NUMBERS) return;
  await expect(page.getByTestId('flywheel-needs-you-indicator')).toContainText('2');
  await expect(count(page, 'needs-you')).toHaveText('2');
  await expect(needsCount(page)).toHaveText('2');
  await expect(waiting(page)).toHaveText('2 questions wait for you · Show');
  // PAN-16 still stands in "Working now", and counts only in "Needs you".
  await expect(count(page, 'working')).toHaveText('1');
  await page.screenshot({ path: path.join(PICTURES, 'home-questions-light.png'), animations: 'disabled', clip: { x: 0, y: 0, width: 1440, height: 1000 } });
  await waiting(page).click();
  await settled(page);
  await expect(waiting(page)).toHaveCount(0);
});

test('no row moves from the first frame until the model is known', async ({ page }) => {
  const held = await open(page);
  await held.load(address(), []);
  await settled(page);
  await page.addInitScript((titles) => {
    const first: Record<string, number> = {};
    const moves: Record<string, number> = {};
    Object.assign(window, { rowMoves: moves });
    const look = () => {
      for (const row of document.querySelectorAll('[data-component="home-page"] .list-row')) {
        const title = titles.find((entry) => row.textContent!.includes(entry));
        const { top, height } = row.getBoundingClientRect();
        if (!title || height === 0) continue;
        first[title] ??= top;
        moves[title] = Math.max(moves[title] ?? 0, Math.abs(top - first[title]));
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, ISSUES.map(({ title }) => title));
  await held.load(address(), ['settings']);
  await settled(page);
  const hint = page.getByText('Choose a model to start the conversation.');
  if (!process.env.PAN8285_NUMBERS) await expect(hint).toHaveCount(0);
  await held.release('settings');
  await expect(page.getByTestId('home-composer-model')).toContainText('Opus', SOON);
  await expect(hint).toHaveCount(0);
  const moves = await page.evaluate(() => (window as unknown as { rowMoves: Record<string, number> }).rowMoves);
  expect(Object.keys(moves).length).toBeGreaterThan(3);
  expectStill(Object.fromEntries(Object.keys(moves).map((title) => [title, 0])), moves, '/, second visit, every frame until the model is known');
});

test('"Needs you" says the true number while a question waits for its place, and the issue counts once', async ({ page }) => {
  const held = await open(page);
  held.say('feeds', needsYou(DECISION));
  await held.load(address(), []);
  await settled(page, { needs: 1, working: 2 });
  held.say('feeds', needsYou(ASKS, DECISION));
  await held.load(address(), ['feeds']);
  await cached(page);
  await link(page, 'PAN-16').hover();
  await held.release('feeds');
  await expect(changes(page)).toBeVisible();
  await expect(needsCount(page)).toHaveText('2');
  await expect(waiting(page)).toHaveText('1 more question waits for you · Show');
  await expect(count(page, 'needs-you')).toHaveText('2');
  await expect(count(page, 'working')).toHaveText('1');
  await expect(link(page, 'PAN-16')).toHaveCount(1);
  await changes(page).click();
  await settled(page);
  await expect(page.getByTestId('flywheel-needs-you-indicator')).toContainText('2');
});

test('an answer that is being typed stays through the last answer and the step', async ({ page }) => {
  const held = await open(page);
  held.say('news', NO_NEWS);
  await held.load(address(), []);
  await settled(page, { news: false });
  held.say('news', NEWS);
  await held.load(address(), ['news']);
  await expect(page.getByTestId('home-needs-you-row')).toHaveCount(2, SOON);
  const field = section(page, 'needs').getByLabel('Your answer');
  await field.click();
  await page.keyboard.type('By area');
  await page.mouse.move(0, 0);
  const before = await tops(page);
  await held.release('news');
  await expect(changes(page)).toHaveText('1 change · Show');
  expectStill(before, await tops(page), '/, an answer being typed');
  await expect(field).toBeFocused();
  await page.keyboard.type(', please');
  await field.blur();
  await settled(page);
  await expect(field).toHaveValue('By area, please');
});

/** A conversation waits for its plan: the one row here that "A" answers. */
const PLAN = {
  key: 'issue:PAN-15', kind: 'pending-input', title: 'PAN-15', ask: 'The plan is ready', issueId: 'PAN-15', since: ago(12),
  subjects: [{
    agentId: '20261231-0042', source: 'conversation', conversationTitle: 'Merge queue', issueId: 'PAN-15', kinds: ['exitPlanMode'], permissionRequestIds: [], since: ago(12),
    pendingProposedPlan: { toolUseId: 'tu-15', askedAt: ago(12), plan: '1. Retry the shard once.' },
  }],
};
/** The oldest stands first, so the true place of this one is above the others. */
const OLDEST = { ...ASKS, since: ago(60), subjects: ASKS.subjects.map((subject) => ({ ...subject, since: ago(60) })) };
const LATER = { ...DECISION, key: 'decision:@env/y', title: 'Move the release to Monday', since: ago(1), decision: { ...DECISION.decision, id: '@env/y', label: 'Move the release to Monday', since: ago(1) } };

for (const width of [1440, 700]) {
  test(`a new question moves no row under the keys, and A answers the marked row only, at ${width} px (PAN-8037)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1700 });
    const sent: string[] = [];
    const held = await open(page);
    page.on('request', (request) => { if (request.method() === 'POST' && /\/plan-action|\/respond|\/answer|\/message|start-planning/.test(request.url())) sent.push(new URL(request.url()).pathname); });
    await page.route('**/api/conversations/20261231-0042/plan-action', (route) => route.fulfill({ json: { ok: true, success: true } }));
    const marked = page.locator('[data-component="home-page"] [data-selected]');
    const box = page.locator('[data-component="home-page"] [contenteditable="true"]').first();
    const keysTop = () => page.getByTestId('home-keys-line').evaluate((line) => line.getBoundingClientRect().top);
    const isMarked = async (text: string) => {
      await expect(marked).toHaveCount(1);
      await expect(marked).toContainText(text);
      await expect.poll(() => marked.evaluate((row) => row.contains(document.activeElement))).toBe(true);
      await expect(box).toHaveText('');
    };

    held.say('feeds', needsYou(PLAN, DECISION));
    await held.load(address(), []);
    await settled(page);
    const keys = await keysTop();
    await held.load(address(), ['feeds']);
    await cached(page);
    // The place of the plan has the row of its issue, and nothing to answer yet.
    await page.keyboard.press('ArrowDown');
    await isMarked(titleOf('PAN-15'));
    await page.keyboard.press('a');
    await isMarked(titleOf('PAN-15'));
    const before = await tops(page);
    expect(await keysTop()).toBe(keys);

    held.say('feeds', needsYou(OLDEST, PLAN, DECISION));
    await held.release('feeds');
    await expect(waiting(page)).toHaveText('1 more question waits for you · Show');
    await isMarked(titleOf('PAN-15'));
    await expect(marked.getByRole('button', { name: /^Approve/ })).toBeVisible();
    // Everything is read, and one more comes: the row with the focus still holds the list.
    held.say('feeds', { ...needsYou(OLDEST, PLAN, DECISION, LATER), revision: 2 });
    await held.news('needs_you.changed', { revision: 2 });
    await expect(waiting(page)).toHaveText('2 more questions wait for you · Show');
    await isMarked(titleOf('PAN-15'));
    expectStill(before, await tops(page), `/, a row marked with the keys, two new questions, ${width} px`);
    expect(await keysTop()).toBe(keys);

    await page.screenshot({ path: path.join(PICTURES, '..', 'pan-8037', `home-held-selected-${width}.png`), animations: 'disabled', clip: { x: 0, y: 0, width, height: 1000 } });

    await page.keyboard.press('a');
    await isMarked(DECISION.title);
    await expect.poll(() => sent).toEqual(['/api/conversations/20261231-0042/plan-action']);
    // The answered row keeps its place, and the next one stays marked.
    held.say('feeds', { ...needsYou(OLDEST, DECISION, LATER), revision: 3 });
    await held.news('needs_you.changed', { revision: 3 });
    await expect(count(page, 'needs-you')).toHaveText('3');
    await isMarked(DECISION.title);
    expectStill(before, await tops(page), `/, the marked row answered, ${width} px`);
    expect(await keysTop()).toBe(keys);

    // The question without a place is reached with "Show", and then with ↓.
    for (let step = 0; step < 12 && !(await waiting(page).evaluate((line) => line === document.activeElement)); step += 1) await page.keyboard.press('Shift+Tab');
    await expect(waiting(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(waiting(page)).toHaveCount(0);
    await expect(changes(page)).toHaveCount(0);
    await expect(marked).toHaveCount(0);
    await page.keyboard.press('ArrowDown');
    await isMarked(titleOf('PAN-16'));
    expect(sent).toHaveLength(1);
  });
}

/** What the agent of PAN-16 asks since the last visit: in its own state, and in the list of "Needs you". */
const NEW_ASKS: Record<string, { agent?: object; permission?: object; subject: object; shows: string }> = {
  permission: {
    permission: { requestId: 'perm-16', agentId: 'agent-pan-16', issueId: 'PAN-16', toolName: 'Bash', description: 'Push the branch', inputPreview: 'git push origin feature/pan-16', createdAt: ago(8) },
    subject: { permissionRequestIds: ['perm-16'], permissionSummary: 'Push the branch' }, shows: 'git push origin feature/pan-16',
  },
  question: {
    agent: { pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: { toolUseId: 'tu-new', askedAt: ago(8), questions: [{ question: QUESTION, options: [{ label: 'By area' }] }] } },
    subject: { kinds: ['askUserQuestion'], pendingAskUserQuestion: { toolUseId: 'tu-new', askedAt: ago(8), questions: [{ question: QUESTION, options: [{ label: 'By area' }] }] } }, shows: QUESTION,
  },
  plan: {
    agent: { pendingInputCount: 1, pendingInputKinds: ['exitPlanMode'], pendingProposedPlan: { toolUseId: 'tu-new', askedAt: ago(8), plan: '1. Group them.' } },
    subject: { kinds: ['exitPlanMode'], pendingProposedPlan: { toolUseId: 'tu-new', askedAt: ago(8), plan: '1. Group them.' } }, shows: 'Plan ready',
  },
};
const newItem = (subject: object) => ({
  key: 'issue:PAN-16', kind: 'pending-input', title: 'PAN-16', ask: 'It waits', issueId: 'PAN-16', since: ago(8),
  subjects: [{ agentId: 'agent-pan-16', source: 'agent', issueId: 'PAN-16', kinds: [], permissionRequestIds: [], since: ago(8), ...subject }],
});
/** Every window that was on the page from its first frame on, also for a moment only. */
const recordWindows = (page: Page) => page.addInitScript(() => {
  const windows: string[] = [];
  Object.assign(window, { windowsSeen: windows });
  new MutationObserver((changed) => {
    for (const { addedNodes } of changed) for (const node of addedNodes) {
      if (!(node instanceof Element)) continue;
      const dialog = node.closest('[role="dialog"], [role="alertdialog"]') ?? node.querySelector('[role="dialog"], [role="alertdialog"]');
      if (dialog) windows.push(dialog.textContent ?? '');
    }
  }).observe(document, { childList: true, subtree: true });
});
const windowsSeen = (page: Page) => page.evaluate(() => (window as unknown as { windowsSeen: string[] }).windowsSeen);
for (const [kind, { agent, permission, subject, shows }] of Object.entries(NEW_ASKS)) {
  // Without the feeds nobody knows what needs the person; without the news it is known, and has no place yet.
  for (const last of ['feeds', 'news'] as const) {
    test(`a new ${kind} opens no window over Home while the ${last} are still read (PAN-8037)`, async ({ page }) => {
      const held = await open(page);
      const marked = page.locator('[data-component="home-page"] [data-selected]');
      const focusOnRow = () => marked.evaluate((row) => row === document.activeElement);
      held.say('feeds', needsYou(DECISION));
      await held.load(address(), []);
      await settled(page, { needs: 1, working: 2 });
      await recordWindows(page);
      held.say('snapshot', snapshotOf(ISSUES.map((issue) => (issue.id === 'PAN-16' ? { ...issue, agent: { ...issue.agent, ...agent }, permission } : issue))));
      held.say('feeds', needsYou(DECISION, newItem(subject)));
      await held.load(address(), ['snapshot', last]);
      await cached(page);
      // Without the feeds, the row of the decision is not known yet, and PAN-12 is the first one.
      await page.keyboard.press('ArrowDown');
      await expect(marked).toHaveCount(1);
      const text = await marked.textContent();
      await held.release('snapshot');
      if (last === 'news') await expect(waiting(page)).toHaveText('1 more question waits for you · Show'.replace('question', kind === 'question' ? 'question' : 'item'));
      await page.waitForTimeout(500);
      expect(await focusOnRow()).toBe(true);
      expect(await marked.textContent()).toBe(text);

      await held.release(last);
      await expect(waiting(page)).toBeVisible();
      expect(await focusOnRow()).toBe(true);
      await waiting(page).click();
      const row = page.getByTestId('home-needs-you-row').filter({ hasText: titleOf('PAN-16') });
      await expect(row).toContainText(shows);
      expect(await windowsSeen(page)).toEqual([]);
    });
  }
}

test('a permission that comes while Home is open opens no window, also before the list has it (PAN-8037)', async ({ page }) => {
  const held = await open(page);
  const marked = page.locator('[data-component="home-page"] [data-selected]');
  await recordWindows(page);
  held.say('feeds', needsYou(DECISION));
  await held.load(address(), []);
  await settled(page, { needs: 1, working: 2 });
  await page.keyboard.press('ArrowDown');
  await expect(marked).toContainText(DECISION.title);
  await held.news('agent.permission_requested', NEW_ASKS.permission!.permission!);
  await page.waitForTimeout(500);
  held.say('feeds', { ...needsYou(DECISION, newItem(NEW_ASKS.permission!.subject)), revision: 2 });
  await held.news('needs_you.changed', { revision: 2 });
  const row = page.getByTestId('home-needs-you-row').filter({ hasText: titleOf('PAN-16') });
  await expect(row).toContainText(NEW_ASKS.permission!.shows);
  expect(await windowsSeen(page)).toEqual([]);
  await expect(marked).toContainText(DECISION.title);
  expect(await marked.evaluate((element) => element === document.activeElement)).toBe(true);
});

for (const theme of ['light', 'dark'] as const) {
  test(`pictures of Home, ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1500 });
    const held = await open(page, theme);
    const shot = (name: string) => page.screenshot({ path: path.join(PICTURES, `home-${name}-${theme}.png`), animations: 'disabled' });
    await held.load(address(), []);
    await settled(page);
    await held.load(address(), ['feeds']);
    await cached(page);
    await expect(changes(page)).toHaveCount(0);
    await shot('held');
    // A first visit has no memory.
    await page.evaluate(() => localStorage.removeItem('overdeck.list-places'));
    await held.load(address(), ['feeds']);
    await cached(page);
    await link(page, 'PAN-12').hover();
    await held.release('feeds');
    await expect(changes(page)).toBeVisible();
    await shot('changes');
    await page.mouse.move(0, 0);
    await settled(page);
    await shot('after');
  });
}
