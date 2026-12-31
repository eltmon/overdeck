/**
 * PAN-8276: the rows of the Issues list keep their place while data arrives. The conversations, the agents and the
 * costs each wait for their own promise, so that each of them can come last. The rows are measured before and
 * after, and nothing may move by more than half a pixel. Saves the pictures in docs/screenshots/pan-8276/.
 *
 * Runs against an isolated dashboard, never the operator's. As in pan-7647-issue-times-old-list.spec.ts the states
 * are seeded through the snapshot cache and `/ws/rpc` is closed. `npm run build` first.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Route } from '@playwright/test';
import type { DerivedIssueState, SessionNode } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOnIssues } from './fixtures/left-lists.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8276');
const PROJECT = 'overdeck';
const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(ms).toISOString();

interface Row {
  id: string;
  title: string;
  state: Omit<DerivedIssueState, 'issueId'>;
  /** In Review starts unfolded. */
  stateLabel: 'In Review' | 'Todo';
}
const REVIEW: Row['state'] = {
  state: 'in-review', pr: { url: 'https://github.test/pull/8', number: 8, reviewState: 'none', checks: 'pending', mergeable: true },
  times: { spans: [{ step: 'review', from: NOW - 18 * 60_000 }] },
};
const PLANNED: Row['state'] = { state: 'planned', times: { spans: [{ step: 'start', from: null }] } };

const EMPTY: Row = { id: 'PAN-99901', title: 'Close the menu with Escape', state: REVIEW, stateLabel: 'In Review' };
const AGENTS: Row = { id: 'PAN-99902', title: 'Load the older pages of a chat', state: REVIEW, stateLabel: 'In Review' };
const WAITING: Row = { id: 'PAN-99903', title: 'Say which rows a search leaves out', state: PLANNED, stateLabel: 'Todo' };
const COSTLY: Row = { id: 'PAN-99904', title: 'Keep the filter when the page reloads', state: PLANNED, stateLabel: 'Todo' };
const LAST: Row = { id: 'PAN-99905', title: 'Show the newest release first', state: PLANNED, stateLabel: 'Todo' };
const ROWS = [EMPTY, AGENTS, WAITING, COSTLY, LAST];
const FOLDED = ROWS.filter((row) => row.stateLabel === 'Todo');

/** 60 characters: together with "Waiting: " it needs a second line in the list. */
const WAITING_TITLE = 'Make the search name every row that it left out of the list.';
const WAITING_WORDS = `Waiting: ${WAITING_TITLE}`;

const conversation = (id: number, title: string, issueId: string, isWorking: boolean) => ({
  id, name: `20261231-000${id}`, title, tmuxSession: `conv-20261231-000${id}`, status: 'active', cwd: '/home/dev/Projects/overdeck', issueId: null,
  createdAt: at(NOW - 6 * HOUR), endedAt: null, lastAttachedAt: null, lastActivityAt: at(NOW - 190 * 60_000), sessionAlive: true, isWorking,
  workedIssues: [{ issueId, at: at(NOW - 4 * HOUR), by: 'commits' }],
});
const CONVERSATIONS = [conversation(41, WAITING_TITLE, WAITING.id, false), conversation(42, 'Page the chat', AGENTS.id, true)];
/** On Work: a conversation that builds a planned issue, so its card says so. */
const BUILDER = [conversation(43, WAITING_TITLE, WAITING.id, true)];
const BUILDER_WORDS = `Building: ${WAITING_TITLE}`;

const agent = (type: SessionNode['type'], presence: SessionNode['presence'], status: string) => ({
  type, sessionId: `${AGENTS.id.toLowerCase()}-${type}`, model: 'claude-sonnet-5', startedAt: at(NOW - HOUR), duration: 300, presence, status,
});
const SESSIONS = [agent('work', 'active', 'running'), agent('planning', 'ended', 'stopped'), agent('test', 'ended', 'stopped')];

type Answer = 'conversations' | 'agents' | 'costs';
const ANSWERS: readonly Answer[] = ['conversations', 'agents', 'costs'];
const URLS: Record<Answer, RegExp> = {
  conversations: /\/api\/conversations(\?|$)/,
  agents: /\/api\/session-trees(\?|$)/,
  costs: /\/api\/costs\/by-issue(\?|$)/,
};
const BODIES: Record<Answer, unknown> = {
  conversations: CONVERSATIONS,
  agents: { trees: [{ projectKey: PROJECT, features: [{ issueId: AGENTS.id, sessions: SESSIONS }] }] },
  costs: { issues: [{ issueId: COSTLY.id, totalCost: 12.34, byModel: {}, byStage: {} }] },
};

test.setTimeout(180_000);
test.use({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

/** Lets one answer go, and returns when the page has it and has painted. `reload` loads the page again, with all three held. */
type Release = ((answer: Answer) => Promise<void>) & { reload: () => Promise<void> };

interface Look {
  cache?: boolean;
  /** `fails`: every read of them is answered with an error. */
  conversations?: unknown[] | 'fails';
  mode?: 'light' | 'dark';
  listWidth?: number;
}

async function open(page: Page, route: string, { cache = true, conversations = CONVERSATIONS, mode = 'light', listWidth }: Look = {}): Promise<Release> {
  await page.clock.setFixedTime(new Date(NOW));
  const issues = ROWS.map(({ id, title }) => ({
    id, identifier: id, title, labels: [], priority: 2, state: 'todo', status: 'Todo', source: 'github',
    url: `https://github.test/issues/${id.slice(4)}`, createdAt: at(NOW - 12 * DAY), updatedAt: at(NOW),
  }));
  const snapshot = {
    sequence: 1, timestamp: at(NOW), specialists: [], backendPanes: [], agents: [], issues,
    derivedIssueStates: ROWS.map(({ id, state }) => ({ issueId: id, ...state })),
  };
  await page.addInitScript(({ entry, theme, width }) => {
    localStorage.setItem('overdeck.ui.theme', theme);
    if (width) localStorage.setItem('overdeck.ui.leftColumnWidth', String(width));
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', '1'); // Its hint covers the rows.
    sessionStorage.setItem('overdeck.logoSting.played', '1');
    if (entry) localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
  }, { entry: cache ? { data: snapshot, timestamp: at(NOW), issuesStripped: false } : null, theme: mode, width: listWidth });
  await openOnIssues(page, [PROJECT], { mergedOpen: true });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{
    key: PROJECT, name: PROJECT, path: '/home/dev/Projects/overdeck', githubRepo: 'eltmon/overdeck', issuePrefixes: ['PAN'],
  }] }));
  await page.route('**/api/issues/resource-allocated*', (r) => r.fulfill({ json: ROWS.map(({ id, title, state, stateLabel }) => ({
    issueId: id, title, projectName: PROJECT, branch: `feature/${id.toLowerCase()}`, status: 'idle', stateLabel, state: state.state, createdAt: at(NOW - 12 * DAY),
    agentStatus: null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [],
  })) }));
  await page.route('**/api/orders*', (r) => r.fulfill({ json: { books: [] } }));
  await page.route('**/api/pipeline/membership*', (r) => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/costs/summary*', (r) => r.fulfill({ json: { week: { totalCost: 0 }, today: { totalCost: 0 } } }));
  await page.route('**/api/sync-status', (r) => r.fulfill({ json: { banner: false } }));
  await pollStatusRoutes(page);

  const newGates = () => Object.fromEntries(ANSWERS.map((answer) => {
    let lift = () => {};
    const lifted = new Promise<void>((resolve) => { lift = resolve; });
    return [answer, { lift, lifted }];
  })) as Record<Answer, { lift: () => void; lifted: Promise<void> }>;
  let gates = newGates();
  for (const answer of ANSWERS) {
    await page.route(URLS[answer], async (r: Route) => {
      await gates[answer].lifted;
      const answered = answer !== 'conversations' ? { json: BODIES[answer] } : conversations === 'fails' ? { status: 500, json: {} } : { json: conversations };
      await r.fulfill(answered).catch(() => {}); // The page was loaded again.
    });
  }

  const load = async (again: boolean) => {
    gates = newGates();
    if (again) await page.reload({ waitUntil: 'domcontentloaded' });
    else await page.goto(`${dashboard.baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
  };
  await load(false);
  const release = async (answer: Answer) => {
    const response = page.waitForResponse(URLS[answer]);
    gates[answer].lift();
    await (await response).finished();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  return Object.assign(release, { reload: () => load(true) });
}

const HOME = `/command-deck/${PROJECT}`;
const listRow = (page: Page, id: string) => page.locator(`[data-component="feature-item"][data-issue-id="${id}"]`);
const words = (page: Page, id: string) => listRow(page, id).getByTestId('issue-state-words');

async function listShown(page: Page): Promise<void> {
  for (const { id } of ROWS) await expect(listRow(page, id)).toBeVisible({ timeout: 30_000 });
  // A notice at the top of the list has a request of its own, and may move the whole list (D-7 of the plan).
  await expect(page.getByText('Refreshing pipeline membership')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
}

const late = (page: Page) => listRow(page, AGENTS.id).getByTestId('feature-late');
const agentRows = (page: Page) => listRow(page, AGENTS.id).locator('[data-section="SessionNode"]');

/** What each of the three answers brings to the list on a first visit. */
async function allArrived(page: Page): Promise<void> {
  await expect(words(page, WAITING.id)).toHaveText(WAITING_WORDS);
  await expect(listRow(page, COSTLY.id)).toContainText('$12');
  await expect(late(page)).toHaveText('3 agents and 1 conversation');
  await expect(listRow(page, EMPTY.id).getByTestId('feature-empty')).toBeVisible();
}

type Boxes = Record<string, { top: number; height: number }>;
/** The top and the height of every row, from the top of its list: a notice can move the whole list. */
const boxes = (page: Page, rows: string, list?: string): Promise<Boxes> => page.evaluate(([rows, list]) => {
  const base = list ? document.querySelector(list)!.getBoundingClientRect().top : 0;
  return Object.fromEntries([...document.querySelectorAll(rows!)].map((el) => {
    const { top, height } = el.getBoundingClientRect();
    return [el.getAttribute('data-issue-id')!, { top: top - base, height }];
  }));
}, [rows, list] as const);
const listBoxes = (page: Page) => boxes(page, '[data-component="feature-item"]', '[data-testid="left-column-lower"]');

function expectSame(after: Boxes, before: Boxes, ids: readonly string[], parts: readonly ('top' | 'height')[]): void {
  for (const id of ids) {
    for (const part of parts) expect(Math.abs(after[id]![part] - before[id]![part]), `${id} ${part}`).toBeLessThanOrEqual(0.5);
  }
}

const EVERY = ROWS.map((row) => row.id);

for (const last of ANSWERS) {
  test(`on a first visit no row moves when the ${last} come last`, async ({ page }) => {
    const release = await open(page, HOME);
    await listShown(page);
    for (const answer of ANSWERS) if (answer !== last) await release(answer);
    const before = await listBoxes(page);
    await release(last);
    await allArrived(page);
    expectSame(await listBoxes(page), before, EVERY, ['top', 'height']);
    // The words are cut; the hover text has all of them.
    await expect(words(page, WAITING.id).locator('[title]')).toHaveAttribute('title', /.+/);
  });
}

test('the next load has the room of the agents and shows them at once, and a press shows them on a first visit', async ({ page }) => {
  const release = await open(page, HOME);
  await listShown(page);
  for (const answer of ANSWERS) await release(answer);
  await late(page).click();
  await expect(agentRows(page)).toHaveCount(3);
  await expect(listRow(page, AGENTS.id).getByTestId('conversation-builder')).toBeVisible();

  await release.reload();
  await listShown(page);
  await expect(listRow(page, AGENTS.id).getByTestId('feature-reading')).toBeVisible();
  const before = await listBoxes(page);
  await release('agents'); // Shown at once, while the conversations are still read.
  await expect(agentRows(page)).toHaveCount(3);
  await expect(late(page)).toHaveCount(0);
  expectSame(await listBoxes(page), before, EVERY, ['top', 'height']);
  await release('conversations');
  await release('costs');
  await expect(listRow(page, AGENTS.id).getByTestId('conversation-builder')).toBeVisible();
  expectSame(await listBoxes(page), before, EVERY, ['top', 'height']);
});

test('known agents are named at once on a first visit, and the conversations join the line', async ({ page }) => {
  const release = await open(page, HOME);
  await listShown(page);
  const before = await listBoxes(page);
  await release('agents');
  await expect(late(page)).toHaveText('3 agents');
  await release('conversations');
  await expect(late(page)).toHaveText('3 agents and 1 conversation');
  await release('costs');
  expectSame(await listBoxes(page), before, EVERY, ['top', 'height']);
});

test('the agents show at once while the read of the conversations fails', async ({ page }) => {
  const release = await open(page, HOME, { conversations: 'fails' });
  await listShown(page);
  await release('conversations'); // It fails, and is tried again for half a minute.
  await release('agents');
  await expect(late(page)).toHaveText('3 agents', { timeout: 5_000 });
  await late(page).click();
  await expect(agentRows(page)).toHaveCount(3);
});

test('a press with the keyboard puts the focus on the first agent row', async ({ page }) => {
  const release = await open(page, HOME);
  await listShown(page);
  for (const answer of ANSWERS) await release(answer);
  await late(page).focus();
  await page.keyboard.press('Enter');
  await expect(agentRows(page).first().locator('button').first()).toBeFocused();
});

// 200 px is the narrowest list.
for (const listWidth of [200, 212, 300]) {
  test(`at a list of ${listWidth} px no row moves, on a first visit and on the next load`, async ({ page }) => {
    const release = await open(page, HOME, { listWidth });
    for (const visit of ['first', 'next']) {
      if (visit === 'next') await release.reload();
      await listShown(page);
      const before = await listBoxes(page);
      for (const answer of ['agents', 'conversations', 'costs'] as const) {
        await release(answer);
        expectSame(await listBoxes(page), before, EVERY, ['top', 'height']);
      }
      await expect(words(page, WAITING.id)).toHaveText(WAITING_WORDS);
    }
  });
}

test('at a list of 300 px the whole state stands before the model, and no lone dot is left', async ({ page }) => {
  const release = await open(page, HOME, { listWidth: 300 });
  await listShown(page);
  for (const answer of ANSWERS) await release(answer);
  await allArrived(page);
  await expect(words(page, AGENTS.id)).toHaveText('In review');
  expect(await words(page, AGENTS.id).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  // The model is either read in its line, or cut off below it with its dot.
  const model = await listRow(page, AGENTS.id).getByTestId('issue-state-extra').evaluate((el) => {
    const line = el.getBoundingClientRect();
    const text = el.firstElementChild!.getBoundingClientRect();
    return { below: text.top >= line.bottom - 1, width: text.width };
  });
  expect(model.below || model.width >= 40, JSON.stringify(model)).toBe(true);
});

test('the card opens and the click hits its issue when the conversations arrive under the pointer', async ({ page }) => {
  const release = await open(page, HOME);
  await listShown(page);
  await release('agents');
  await release('costs');
  await words(page, LAST.id).hover();
  await release('conversations'); // Within the 350 ms that the card waits.
  const card = page.locator('[data-component="issue-peek"]');
  await expect(card).toContainText(LAST.title);
  await page.mouse.down();
  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(LAST.id));
  await expect(page.getByTestId('issue-drawer')).toBeVisible();
});

for (const mode of ['light', 'dark'] as const) {
  test(`pictures of the list while it reads, on a first visit and loaded again, ${mode}`, async ({ page }) => {
    const release = await open(page, HOME, { mode });
    const shot = (name: string) => page.screenshot({ path: `${PICTURES}/${name}-${mode}.png`, clip: { x: 0, y: 0, width: 560, height: 1000 } });
    await listShown(page);
    // With all three answers held back, every row already has its title, its ID and its words.
    for (const { id, title } of ROWS) {
      await expect(listRow(page, id)).toContainText(title);
      await expect(listRow(page, id)).toContainText(id);
      await expect(words(page, id)).toBeVisible();
    }
    for (const { id } of [EMPTY, AGENTS]) await expect(listRow(page, id).getByTestId('feature-reading')).toBeVisible();
    await shot('reading');
    for (const answer of ANSWERS) await release(answer);
    await allArrived(page);
    await shot('first-visit');
    await release.reload();
    await listShown(page);
    for (const answer of ANSWERS) await release(answer);
    await expect(agentRows(page)).toHaveCount(3);
    await shot('loaded-again');
  });
}

test('without a snapshot cache no folded row changes its height when the conversations come last', async ({ page }) => {
  const release = await open(page, HOME, { cache: false });
  await listShown(page);
  await release('agents');
  await release('costs');
  const before = await listBoxes(page);
  await release('conversations');
  await expect(words(page, WAITING.id)).toHaveText(WAITING_WORDS);
  expectSame(await listBoxes(page), before, FOLDED.map((row) => row.id), ['height']);
});

for (const [route, rows] of [['/work/list', '[data-component="issue-row"]'], ['/work/board', '[data-component="issue-card"]']] as const) {
  test(`no row of ${route} moves when the conversations come last`, async ({ page }) => {
    const release = await open(page, route, { conversations: BUILDER });
    for (const { id } of ROWS) await expect(page.locator(`${rows}[data-issue-id="${id}"]`)).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready);
    await release('agents'); // Work reads no costs.
    const before = await boxes(page, rows);
    await release('conversations');
    await expect(page.locator(`${rows}[data-issue-id="${WAITING.id}"]`).getByTestId('issue-state-words')).toHaveText(BUILDER_WORDS);
    expectSame(await boxes(page, rows), before, ROWS.map((row) => row.id), ['top', 'height']);
  });
}
