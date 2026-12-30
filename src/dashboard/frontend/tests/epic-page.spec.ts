/**
 * PAN-7139: the epic page and its row in the Workspaces section in a real
 * browser. At 390, 780, 1100 and 1440 px, in light and dark, with the data of
 * the approved mockup (docs/design/mockups/workstreams) and with 40 tickets
 * whose titles have 120 characters: nothing scrolls sideways and no two texts
 * of a row overlap.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) in a fresh browser context per test.
 * Every API the page reads is mocked, except in the last test, which sends one
 * write to the isolated dashboard itself. `npm run build` first: the fixture
 * serves the built frontend from `dist`. Set EPIC_PAGE_SCREENSHOT_DIR to keep
 * the screenshots.
 */
import path from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import type {
  EpicFoundPullRequest, EpicListedPullRequest, EpicReadResponse, EpicSummary, EpicTicket, EpicTicketStateName, EpicWait,
} from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOnIssues } from './fixtures/left-lists.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const KEY = 'FERRY-200';
const prUrl = (repo: string, number: number) => `https://github.com/acme/${repo}/pull/${number}`;

function pr(repo: string, number: number, over: Partial<EpicListedPullRequest> = {}): EpicListedPullRequest {
  return {
    url: prUrl(repo, number), repository: `acme/${repo}`, number, title: `${repo} ${number}`, state: 'open', isDraft: false, headRef: `branch-${number}`, adopted: true,
    checks: 'passing', review: 'none', mergeable: true, waits: [], ...over,
  };
}
const ready = (repo: string, number: number, over: Partial<EpicListedPullRequest> = {}) => pr(repo, number, { review: 'approved', ready: true, ...over });
const settled = (repo: string, number: number, state: 'merged' | 'closed') => pr(repo, number, { state, checks: null, review: null, mergeable: null });

function wait(id: number, from: [string, number], to: [string, number], over: Partial<EpicWait> & { title?: string; author?: string } = {}): EpicWait {
  const { title = 'Reserve adjacent seats', author = 'ines', ...rest } = over;
  return {
    id, waitingUrl: prUrl(...from),
    pullRequest: { url: prUrl(...to), repository: `acme/${to[0]}`, number: to[1], title, author, state: 'open', isDraft: false, headRef: 'x', stale: false },
    ticket: 'QUAY-61', until: 'merged', done: false, status: 'open', statusText: 'Still open', confirmedAt: null, ...rest,
  };
}

const found = (repo: string, number: number, title: string, headRef: string, over: Partial<EpicFoundPullRequest> = {}): EpicFoundPullRequest => ({
  url: prUrl(repo, number), repository: `acme/${repo}`, number, title, state: 'open', headRef, author: 'tomas', matchedBy: ['branch'], confirmed: false, ...over,
});

function ticket(key: string, title: string, state: EpicTicketStateName, stateText: string, over: Partial<EpicTicket> = {}): EpicTicket {
  return {
    key, title, url: `https://tracker.test/browse/${key}`, projectKey: 'web', trackerStatus: 'In progress', assignee: null, state, stateText, agentLive: false,
    pullRequests: [], pullRequestsIncomplete: false, found: [], mentions: [], leftOut: [], optional: null, replaced: null, ...over,
  };
}

function countsOf(tickets: readonly EpicTicket[]): EpicReadResponse['counts'] {
  const byState: Record<EpicTicketStateName, number> = { unknown: 0, finished: 0, blocked: 0, 'needs-you': 0, 'in-progress': 0, 'merged-not-finished': 0, 'not-started': 0 };
  for (const { state } of tickets) byState[state] += 1;
  return { total: tickets.length, byState };
}

function epicOf(children: EpicTicket[], over: Partial<EpicReadResponse> = {}): EpicReadResponse {
  return {
    key: KEY, tracker: 'jira', title: 'Group bookings for ferries', url: `https://tracker.test/browse/${KEY}`, trackerStatus: 'In progress', finished: false,
    children, childrenTruncated: false, counts: countsOf(children), needed: countsOf(children.filter((child) => !child.optional && !child.replaced)),
    signal: { name: 'needs-you', count: 1 }, kept: { id: 1 }, attached: [], foundCount: children.reduce((sum, child) => sum + child.found.length, 0),
    prSearch: { state: 'done', done: 5, total: 5, errors: [], unsupportedKeys: [] }, readAt: new Date().toISOString(), stale: false, ...over,
  };
}

/** The mockup's data. */
function mockupEpic(): EpicReadResponse {
  return epicOf([
    ticket('FERRY-203', 'Group booking form', 'needs-you', 'Approved, waits for the merge', { pullRequests: [ready('rider-web', 132)] }),
    ticket('FERRY-204', 'Let a group pick seats together', 'blocked', 'Blocked', {
      pullRequests: [ready('booking-api', 93, { waits: [wait(11, ['booking-api', 93], ['seat-gateway', 318], { until: 'deployed', status: 'deploy-not-visible', statusText: 'Merged, deploy not visible' })] })],
    }),
    ticket('FERRY-207', 'Share the passenger list with a link', 'blocked', 'Blocked', {
      agentLive: true, pullRequests: [pr('rider-web', 139, { isDraft: true, waits: [wait(12, ['rider-web', 139], ['rider-web', 132], { ticket: 'FERRY-203', author: 'ada' })] })],
      found: [found('rider-web', 128, 'Try a link token', 'spike/FERRY-207-token')],
    }),
    ticket('FERRY-201', 'Hold seats for a group', 'merged-not-finished', 'Merged, In QA', { pullRequests: [settled('booking-api', 88, 'merged')] }),
    ticket('FERRY-206', 'Show groups on the dock screens', 'not-started', 'Not started', {
      optional: { id: 21 }, found: [found('dock-screens', 61, 'Show the group name on the dock screens', 'groups', { matchedBy: ['title'] })],
    }),
    ticket('FERRY-202', 'Group price rules', 'finished', 'Finished', {
      pullRequests: [settled('fare-engine', 41, 'merged')],
      mentions: [{ url: prUrl('fare-engine', 44), repository: 'acme/fare-engine', number: 44, title: 'Tidy the price tables', state: 'merged', headRef: 'tidy', author: 'ines', matchedBy: ['body'] }],
    }),
    ticket('FERRY-205', 'Email the passenger list', 'finished', 'Replaced by FERRY-207', { replaced: { id: 22, by: 'FERRY-207' }, pullRequests: [settled('booking-api', 79, 'closed')] }),
  ], { attached: [{ id: 31, author: 'tomas', state: 'in-progress', stateText: 'In review', pullRequest: pr('dock-screens', 58, { itemId: 31, title: 'Raise the log limit for group events', review: 'review-requested' }) }] });
}

const LONG = 'Let every passenger of a large group choose a seat next to somebody whom they know, also on the return trip in the evening'.padEnd(120, '.').slice(0, 120);
const UNBROKEN = `https://tracker.test/${'a-very-long-path-without-a-space/'.repeat(4)}`.slice(0, 120);
const STATES: ReadonlyArray<[EpicTicketStateName, string]> = [
  ['needs-you', 'Changes requested'], ['blocked', 'Blocked'], ['in-progress', 'Ready for acceptance testing in Jira'], ['unknown', 'Status unknown: Jira did not answer'],
  ['merged-not-finished', 'Merged, Waiting for the release of the second quarter'], ['not-started', 'Not started'],
];

/** 40 tickets with titles of 120 characters; every row has all that a row can have. */
function longEpic(): EpicReadResponse {
  const repo = 'passenger-information-gateway-service';
  const children = Array.from({ length: 40 }, (_, index) => {
    const [state, stateText] = STATES[index % STATES.length]!;
    const number = 1000 + index;
    return ticket(`FERRY-${3000 + index}`, index % 7 === 3 ? UNBROKEN : LONG, state, stateText, {
      optional: index % 5 === 4 ? { id: 100 + index } : null,
      pullRequests: [
        ready(repo, number, { waits: state === 'blocked' ? [wait(200 + index, [repo, number], [repo, 9000], { until: 'deployed', status: 'deploy-not-visible', statusText: 'Merged' })] : [] }),
        pr('web', number, { isDraft: true, review: 'changes-requested', checks: 'failing' }), settled('api', number, 'merged'),
      ],
      found: index % 3 === 0 ? [found(repo, 2000 + index, LONG, `feature/FERRY-${3000 + index}-${'with-a-long-branch-name'.repeat(3)}`)] : [],
    });
  });
  return epicOf(children, { title: LONG, prSearch: { state: 'done', done: 3, total: 5, errors: [{ repository: `acme/${repo}`, message: 'timed out' }, { repository: 'acme/web', message: 'HTTP 502' }], unsupportedKeys: [] } });
}

const registryRow = (id: string, issueId: string, title: string, over: Record<string, unknown> = {}) => ({
  id, projectId: 'web', kind: 'issue', origin: 'pipeline', name: id, issueId, isFavorite: false, isArchived: false, title, lastAccessedAt: Date.now(), memoryPhase: null,
  projectName: 'web', gathered: true, pipeline: { state: 'in-review' }, ...over,
});
const registry = [
  registryRow('ws-203', 'FERRY-203', 'Group booking form', { pipeline: { state: 'in-review', pr: { checks: 'green', reviewState: 'approved', mergeable: true, merged: false } } }),
  registryRow('ws-204', 'FERRY-204', 'Let a group pick seats together'), registryRow('ws-207', 'FERRY-207', 'Share the passenger list with a link', { pipeline: { state: 'working', agentLive: true } }),
  registryRow('ws-188', 'FERRY-188', 'Retry failed ticket scans', { lastAccessedAt: 1, memberProjects: ['web', 'api'] }),
];

const conversation = (id: number, name: string, title: string, over: Record<string, unknown> = {}) => ({
  id, name, title, tmuxSession: name, status: 'active', cwd: '/w/web', issueId: null, createdAt: new Date(Date.now() - id * 3_600_000).toISOString(), endedAt: null,
  lastAttachedAt: null, sessionAlive: true, harness: 'claude-code', model: 'claude-opus-5-6', ...over,
});
const conversations = [
  conversation(1, 'conv-load', 'Check the load test for big groups', {
    issueId: KEY, pendingInputCount: 1, pendingAskUserQuestion: { toolUseId: 't', askedAt: '', questions: [{ question: 'Is 400 people per sailing the right limit?', options: [] }] },
  }),
  conversation(2, 'conv-list', 'Build the passenger list link', { issueId: 'FERRY-207', isWorking: true, harness: 'codex', model: 'gpt-5.6' }),
  conversation(3, 'conv-seats', 'Hold and pick seats together', { issueId: 'FERRY-204', sessionAlive: false }),
  conversation(4, '@attic-env/20261220-0001', 'Work out the group price rules', { issueId: 'FERRY-202', origin: 'linked', machineLabel: 'attic.local', machineState: 'online', sessionAlive: false }),
];

function summaryOf(epic: EpicReadResponse): EpicSummary {
  const { key, title, url, tracker, finished, counts, needed, signal, readAt } = epic;
  return { key, id: 1, title, url, tracker, finished, counts, needed, signal, ticketKeys: (epic.children as EpicTicket[]).map((child) => child.key), readAt, waits: [] };
}

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

interface Mock { epic: EpicReadResponse; writes: Array<{ method: string; path: string; body: unknown }>; onWrite?: (write: Mock['writes'][number]) => unknown }

async function openEpic(browser: Browser, mock: Mock, { theme = 'light', width = 1440, height = width < 600 ? 844 : 900 }: { theme?: 'light' | 'dark'; width?: number; height?: number } = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  await page.addInitScript((t) => {
    localStorage.setItem('overdeck.ui.theme', t);
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    // The design is drawn without the Activity Feed side panel.
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, theme);
  await openOnIssues(page, ['', '__all-projects__', 'web'], { workspacesOpen: true });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: 'web', name: 'web', path: '/w/web', issuePrefixes: ['FERRY'] }] }));
  await page.route(/\/api\/workspace-registry(\?.*)?$/, (route) => route.fulfill({ json: { workspaces: registry } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/agent-requests', (route) => route.fulfill({ json: { requests: [] } }));
  await page.route('**/api/costs/by-issue', (route) => route.fulfill({ json: { issues: [{ issueId: 'FERRY-204', totalCost: 41.7 }] } }));
  await page.route(/\/api\/epics$/, (route) => route.fulfill({ json: { epics: [summaryOf(mock.epic)] } }));
  await page.route(/\/api\/epics\/.+$/, (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: mock.epic });
    const write = { method: request.method(), path: new URL(request.url()).pathname, body: request.postData() ? request.postDataJSON() as unknown : null };
    mock.writes.push(write);
    return route.fulfill({ json: mock.onWrite?.(write) ?? {} });
  });
  await page.goto(`${dashboard.baseUrl}/epics/${KEY.toLowerCase()}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByTestId('epic-work')).toBeVisible({ timeout: 30_000 });
  const closeFeed = page.getByRole('button', { name: 'Close activity feed' });
  if (await closeFeed.isVisible()) await closeFeed.click();
  return page;
}

function shotPath(file: string): string {
  const dir = process.env.EPIC_PAGE_SCREENSHOT_DIR;
  return dir ? path.join(dir, file) : test.info().outputPath(file);
}

/** The whole page: its own scroller is taller than the window. */
async function shootPage(page: Page, file: string): Promise<void> {
  const viewport = page.viewportSize()!;
  const extra = await page.getByTestId('epic-page').evaluate((element) => element.scrollHeight - element.clientHeight);
  await page.setViewportSize({ width: viewport.width, height: Math.min(viewport.height + extra, 6_000) });
  await page.screenshot({ path: shotPath(file) });
  await page.setViewportSize(viewport);
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => [document.scrollingElement!, ...document.querySelectorAll('[data-testid="epic-page"], [data-testid="epic-work"], [data-testid="left-column-lower"]')]
    .map((element) => [element.getAttribute('data-testid') ?? 'document', element.scrollWidth - element.clientWidth]));
  expect(overflow.filter(([, pixels]) => Number(pixels) > 0)).toEqual([]);
}

/** Pairs of texts that cover each other inside one work row, and texts that leave their row. */
async function badTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const bad: string[] = [];
    for (const row of document.querySelectorAll('[data-testid="epic-work"] li')) {
      const bounds = row.getBoundingClientRect();
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const texts: Array<{ text: string; rects: DOMRect[] }> = [];
      while (walker.nextNode()) {
        if (!walker.currentNode.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        texts.push({ text: walker.currentNode.textContent.slice(0, 40), rects: [...range.getClientRects()] });
      }
      texts.forEach(({ text, rects }, index) => {
        if (rects.some((rect) => rect.right > bounds.right + 1 || rect.left < bounds.left - 1)) bad.push(`outside: ${text}`);
        for (const other of texts.slice(index + 1)) {
          const covers = rects.some((a) => other.rects.some((b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 3));
          if (covers) bad.push(`overlap: ${text} | ${other.text}`);
        }
      });
    }
    return bad;
  });
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [390, 780, 1100, 1440]) {
    test(`the epic page fits ${width} px (${theme})`, async ({ browser }) => {
      const long = await openEpic(browser, { epic: longEpic(), writes: [] }, { theme, width });
      await expect(long.getByTestId(/^epic-row-/)).toHaveCount(40);
      await expectNoSidewaysScroll(long);
      expect(await badTexts(long)).toEqual([]);
      await shootPage(long, `epic-long-${width}-${theme}.png`);
      await long.context().close();

      const page = await openEpic(browser, { epic: mockupEpic(), writes: [] }, { theme, width });
      await expect(page.getByRole('heading', { level: 2, name: 'Merge rider-web #132' })).toBeVisible();
      await expect(page.locator('main .bg-primary')).toHaveCount(1);
      await page.getByRole('button', { name: /^Finished/ }).click();
      await page.getByRole('button', { name: /^Maybe related/ }).click();
      await expectNoSidewaysScroll(page);
      expect(await badTexts(page)).toEqual([]);
      await shootPage(page, `epic-${width}-${theme}.png`);
      if (width < 900) {
        await page.getByTestId('topbar-open-navigation').click();
        await expect(page.getByTestId('sidebar-ticket-workspace-ws-204')).toBeVisible();
        await page.screenshot({ path: shotPath(`epic-drawer-${width}-${theme}.png`) });
      }
      await page.context().close();
    });
  }
}

test('New conversation stays whole with an epic open in a window 700 px high', async ({ browser }) => {
  const page = await openEpic(browser, { epic: mockupEpic(), writes: [] }, { height: 700 });
  const epicRow = page.getByTestId('sidebar-epic-FERRY-200');
  await expect(epicRow.getByTestId(/^sidebar-ticket-workspace-/)).toHaveCount(3);
  await expect(page.getByTestId('sidebar-epic-signal-FERRY-200')).toHaveText('2 wait for you');
  const button = page.getByTestId('left-column').getByRole('button', { name: /^New conversation/ }).first();
  const { inside, uncovered } = await button.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const column = element.closest('[data-testid="left-column"]')!.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { inside: box.top >= column.top && box.bottom <= column.bottom && box.left >= column.left && box.right <= column.right && box.bottom <= innerHeight, uncovered: element.contains(top) };
  });
  expect({ inside, uncovered }).toEqual({ inside: true, uncovered: true });
  await page.getByTestId('left-column').screenshot({ path: shotPath('epic-section-700.png') });
  await page.context().close();
});

test('confirm with one unticked, add a wait, Undo, and go Back and reload', async ({ browser }) => {
  const mock: Mock = { epic: mockupEpic(), writes: [] };
  const page = await openEpic(browser, mock);
  await expect(page).toHaveURL(/\/epics\/ferry-200$/);
  await expect(page.getByTestId('topbar-crumb')).toHaveText('Workspaces/FERRY-200');

  // Confirm one of the two finds.
  await page.getByRole('button', { name: '2 found, not confirmed' }).click();
  const list = page.getByTestId('epic-found-list');
  await list.getByRole('checkbox').nth(1).uncheck();
  await list.screenshot({ path: shotPath('epic-found-list.png') });
  const asked = mock.epic;
  mock.onWrite = ({ method }) => {
    const withoutFinds = (asked.children as EpicTicket[]).map((child) => ({ ...child, found: [] }));
    mock.epic = method === 'DELETE' ? asked : { ...asked, children: withoutFinds, foundCount: 0 };
    return method === 'DELETE' ? { removed: {} } : { items: [{ id: 71 }, { id: 72 }] };
  };
  await list.getByRole('button', { name: 'Confirm 1, leave out 1' }).click();
  await expect(page.getByText('1 confirmed, 1 left out')).toBeVisible();
  await expect(page.getByRole('button', { name: /found, not confirmed/ })).toHaveCount(0);
  expect(mock.writes).toEqual([{ method: 'POST', path: `/api/epics/${KEY}/answers`, body: {
    confirm: [{ ticket: 'FERRY-207', pr: prUrl('rider-web', 128) }], notThisTicket: [{ ticket: 'FERRY-206', pr: prUrl('dock-screens', 61) }],
  } }]);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('button', { name: '2 found, not confirmed' })).toBeVisible();
  expect(mock.writes.slice(1).map((write) => write.path)).toEqual([`/api/epics/${KEY}/items/71`, `/api/epics/${KEY}/items/72`]);

  // Add a wait from the list of the epic's open pull requests.
  mock.writes.length = 0;
  mock.onWrite = () => ({ item: { id: 73 }, created: true, pullRequest: null });
  await page.getByRole('button', { name: 'dock-screens #58 waits for…' }).click();
  const panel = page.getByTestId('epic-wait-panel');
  await panel.getByRole('radio', { name: /rider-web #132/ }).check();
  await panel.screenshot({ path: shotPath('epic-wait-panel.png') });
  await panel.getByRole('button', { name: 'Add wait' }).click();
  await expect(panel).toHaveCount(0);
  expect(mock.writes).toEqual([{ method: 'POST', path: `/api/epics/${KEY}/items`, body: { kind: 'wait', subject: prUrl('dock-screens', 58), target: prUrl('rider-web', 132), until: 'merged' } }]);

  // The menu of a row near the right edge stays inside the window.
  await page.getByRole('button', { name: 'More for FERRY-206' }).click();
  const menu = await page.getByRole('menu').boundingBox();
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(1440);
  await expect(page.getByRole('menuitem', { name: 'Mark as needed' })).toBeVisible();
  await page.screenshot({ path: shotPath('epic-row-menu.png') });
  await page.keyboard.press('Escape');

  // All workspaces and Back, then a reload.
  await page.getByTestId('sidebar-all-workspaces').click();
  await expect(page.getByTestId('ticket-workspaces-epic-FERRY-200')).toBeVisible();
  await page.screenshot({ path: shotPath('epic-all-workspaces.png') });
  await page.goBack();
  await expect(page.getByTestId('epic-page')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Group bookings for ferries' })).toBeVisible();
  await page.context().close();
});

test('the dashboard takes a write from the page itself, with the headers of epicApi.ts', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${dashboard.baseUrl}/epics`, { waitUntil: 'domcontentloaded' });
  const answer = await page.evaluate(async () => {
    const response = await fetch('/api/epics/ZZZ-1/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'kept' }) });
    return { status: response.status, body: await response.json() as { code?: string } };
  });
  expect(answer).toMatchObject({ status: 404, body: { code: 'unknown-epic' } });
  await context.close();
});
