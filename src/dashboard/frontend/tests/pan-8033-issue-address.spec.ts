/**
 * PAN-8033: the address of an issue opens the full page for everybody, whatever mode Home remembers, and every function
 * of the Simple issue page, which is gone, works from there: by real presses, at 1440 and 390 px, each request once.
 *
 * On an isolated dashboard with a seeded store; no start, merge, answer or message reaches the server.
 * `npm run build` first. Pictures go to docs/screenshots/pan-8033/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { minutesAgo, seedSimplePage, snapshotEntry, type SeededIssue } from './fixtures/simple-issue.js';

test.setTimeout(120_000);

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8033');
const WIDTHS = [1440, 390] as const;
const FULL_PAGE = /\/command-deck\/overdeck\/PAN-1(\?|$)/;
const TITLE = 'Remember the last open project';
const DESCRIPTION = 'When Overdeck opens, it shows the first project of the list. It should open the project that was open last, also after a restart.';
const RESTARTED = 'Overdeck restarted during the start.';

const PR = { url: 'https://github.com/acme/demo/pull/9', number: 9, state: 'open', reviewState: 'none', checks: 'green', mergeable: true };
const agent = (over: object = {}) => ({ id: 'agent-pan-1', ...over });
const QUESTION = {
  toolUseId: 'tu-1',
  askedAt: minutesAgo(3),
  questions: [{ question: 'Which project should open first?', context: 'Both are open now.', options: [{ label: 'The last one', description: 'As it was before.' }, { label: 'The first in the list' }] }],
};
const asks = { hasPendingQuestion: true, pendingInputCount: 1 };

const one = ({ issue, ...rest }: Omit<SeededIssue, 'id' | 'derived'> & { derived?: object }, id = 'PAN-1', title = TITLE) =>
  ({ id, title, issue: { description: DESCRIPTION, ...issue }, ...rest }) as SeededIssue;

const PLANNED = one({ issue: { hasPlan: true }, derived: { state: 'planned', planWritten: true } });
const WORKING = one({ issue: { state: 'in_progress' }, agents: [agent()], derived: { state: 'working', agentLive: true } });
const STUCK = one({ issue: { state: 'in_progress' }, agents: [agent({ status: 'stuck' })], derived: { state: 'working', attention: 'stuck' } });
const CHANGES = one({ issue: { state: 'in_review' }, agents: [agent()], derived: { state: 'changes-requested', agentLive: true, pr: { ...PR, reviewState: 'changes-requested' } } });
const READY = one({ issue: { state: 'in_review' }, agents: [agent({ status: 'stopped' })], derived: { state: 'ready', pr: { ...PR, reviewState: 'approved', approvedAtHead: true } } });
const PARKED = one({ issue: { hasPlan: true, labels: ['parked'] }, derived: { state: 'parked', planWritten: true } });
const ASKING = one({
  issue: { state: 'in_progress' }, agents: [agent({ ...asks, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: QUESTION })],
  derived: { state: 'working', agentLive: true, attention: 'needs-you' },
});
/** A question that Overdeck cannot quote: it stands only on the screen of the agent. */
const ASKING_ON_SCREEN = one({
  issue: { state: 'in_progress' }, agents: [agent({ ...asks, pendingInputKinds: ['paneQuestion'] })],
  derived: { state: 'working', agentLive: true, attention: 'needs-you' },
});
const starting = (phase: 'preparing' | 'failed', reason?: string) => one({
  issue: { hasPlan: true }, derived: { state: 'planned', planWritten: true, start: { phase, step: 'work', at: minutesAgo(1), ...(reason ? { reason } : {}) } },
});

const STORY = [
  'I read the start of the app first.',
  'The project list is sorted before the last project is known.',
  'I wrote a test that shows the problem.',
  'The last project is now stored when you change it.',
  'The test passes.',
  'I look at the settings page next.',
].map((text, index) => ({ id: `a${index}`, role: 'assistant', text, createdAt: minutesAgo(30 - index * 4), completedAt: minutesAgo(30 - index * 4) }));
const MESSAGES = { messages: STORY, workLog: [], streaming: false };

const SIGN_IN = {
  id: 'request-1', kind: 'sign-in', agentId: 'agent-pan-1', agentKind: 'agent', issueId: 'PAN-1', label: 'agent-pan-1 · PAN-1', name: 'Slack',
  prompt: 'To create the Slack app', tabId: 'tab-slack', createdAt: minutesAgo(4), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};
const ASK = 'PAN-1 changes the release script, say whether it may';
const FLYWHEEL = {
  conversation: null, inFlight: [],
  lastTick: {
    tick: 12, pick: null, phase: 'watch', inFlight: [], needsYou: ASK, at: minutesAgo(2), messageId: 'm12',
    needsYouItems: [{ text: ASK, firstRaisedTick: 11, firstRaisedAt: minutesAgo(20), context: 'The plan touches the release script. May it?' }],
  },
};

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ context }) => {
  await Promise.all(context.pages().map((page) => page.unrouteAll({ behavior: 'ignoreErrors' })));
});

/** What the server knows. A test changes it, and the next load finds it. */
interface Server { issues: SeededIssue[]; constraint?: object; unreachable?: boolean }
interface Visit { width?: number; mode?: 'simple' | 'advanced' | null; url?: string; routes?: () => Promise<void> }

async function prepare(page: Page, server: Server, { width = 1440, mode = 'simple', routes }: Visit = {}): Promise<void> {
  await seedSimplePage(page, server.issues);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => {
    if (server.unreachable) return ws.close();
    ws.onMessage((raw) => {
      for (const frame of [JSON.parse(raw.toString()) as Record<string, unknown>].flat()) {
        const reply = (body: object) => ws.send(JSON.stringify({ requestId: String(frame['id']), ...body }));
        if (frame['_tag'] === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
        if (frame['_tag'] !== 'Request') continue;
        if (frame['tag'] === WS_METHODS.getSnapshot) reply({ _tag: 'Exit', exit: { _tag: 'Success', value: snapshotEntry(server.issues).data } });
        if (frame['tag'] === WS_METHODS.replayEvents) reply({ _tag: 'Exit', exit: { _tag: 'Success', value: [] } });
        if (frame['tag'] === WS_METHODS.subscribeConversationMessages) reply({ _tag: 'Chunk', values: [{ kind: 'messages', snapshot: true, ...MESSAGES }] });
      }
    });
  });
  await page.route('**/api/agents/*/conversation?*', (route) => route.fulfill({ json: MESSAGES }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: 'overdeck', name: 'overdeck', path: '/home/dev/overdeck', githubRepo: 'acme/overdeck', issuePrefixes: ['PAN'] }] }));
  await page.route('**/api/backlog/issue-state?*', (route) => {
    const { issue, derived } = server.issues[0]!;
    const planned = issue?.['hasPlan'] === true;
    return route.fulfill({ json: {
      issueId: 'PAN-1', gate: 'auto', planning: planned ? 'planned' : null, inSequence: true, constraint: server.constraint ?? null,
      state: { ready: true, planned, parked: derived?.state === 'parked', vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto' },
    } });
  });
  await page.route('**/api/command-deck/activity/PAN-1*', (route) => route.fulfill({ json: {
    issueId: 'PAN-1', totalCost: 0,
    sections: (server.issues[0]!.agents ?? []).map(({ id, role = 'work', status = 'running' }) => ({ type: role, sessionId: id, model: 'claude-opus-5-5', status, startedAt: minutesAgo(40) })),
  } }));
  await pollNeedsYouRoutes(page);
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/questions', (route) => route.fulfill({ json: { questions: [], endedIds: [] } }));
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 0, agentCount: 1, activeCount: 1, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } } }));
  // What an empty home asks for is no part of the issue.
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.addInitScript((uiMode) => {
    if (uiMode === null) localStorage.removeItem('overdeck:ui-mode');
    else localStorage.setItem('overdeck:ui-mode', uiMode);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, mode);
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  await routes?.();
}

/** Loads the address of the issue and waits until the full page is there. */
async function open(page: Page, server: Server, visit: Visit = {}): Promise<void> {
  await prepare(page, server, visit);
  await page.goto(`${dashboard.baseUrl}${visit.url ?? '/issues/PAN-1'}`, { waitUntil: 'domcontentloaded' });
  await expect(band(page)).toBeVisible({ timeout: 30_000 });
}

const issuePage = (page: Page): Locator => page.locator('main');
const band = (page: Page): Locator => issuePage(page).getByTestId('issue-top-band');
const tab = (page: Page, name: string): Locator => issuePage(page).getByRole('tablist', { name: 'Issue sections' }).getByRole('tab', { name });
const bandButton = (page: Page, name: string): Locator => band(page).getByRole('button', { name, exact: true });

/** Another address without a page load, so that what the page remembers stays. */
const goTo = (page: Page, url: string) => page.evaluate((to) => { history.pushState(null, '', to); dispatchEvent(new PopStateEvent('popstate')); }, url);

/** Answers every write to `address` itself, and keeps what the page sent. */
async function writes(page: Page, address: string, answer: (route: Route) => Promise<void> = (route) => route.fulfill({ json: { success: true } })): Promise<unknown[]> {
  const sent: unknown[] = [];
  await page.route(address, async (route) => {
    if (route.request().method() === 'GET') return route.fallback();
    sent.push(route.request().postDataJSON());
    await answer(route);
  });
  return sent;
}

/** The request came once, and no second one follows it. */
async function sentOnce(page: Page, sent: unknown[], body?: unknown): Promise<void> {
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
  expect(sent).toHaveLength(1);
  if (body !== undefined) expect(sent[0]).toEqual(expect.objectContaining(body as object));
}

/** Nothing scrolls sideways, and no part of the top or the message box ends outside the page or is cut off. */
async function fits(page: Page, name: string): Promise<void> {
  await expect.poll(() => issuePage(page).evaluate((root) => {
    const bounds = root.getBoundingClientRect();
    const found = [document.documentElement, root].filter((element) => element.scrollWidth > element.clientWidth + 1).map((element) => `${element.tagName} scrolls sideways`);
    for (const part of root.querySelectorAll('[data-section="Header bar"], [data-testid="issue-top-band"], [data-testid="issue-message-dock"]')) {
      for (const element of [part, ...part.querySelectorAll('button, input, h1, h3, p')]) {
        if (!element.checkVisibility({ visibilityProperty: true })) continue;
        const box = element.getBoundingClientRect();
        if (box.left < bounds.left - 0.5 || box.right > bounds.right + 0.5) found.push(`"${element.textContent!.trim().slice(0, 40)}" ends outside the page`);
      }
    }
    return found;
  }), { message: name }).toEqual([]);
}

async function picture(page: Page, name: string): Promise<void> {
  await fits(page, name);
  await page.evaluate(() => document.fonts.ready);
  for (const theme of ['light', 'dark']) {
    await page.evaluate((dark) => {
      document.documentElement.classList.add('no-transitions');
      document.documentElement.classList.toggle('dark', dark);
    }, theme === 'dark');
    await page.screenshot({ path: path.join(PICTURES, `${name}-${theme}.png`), animations: 'disabled' });
  }
}

for (const width of WIDTHS) {
  for (const mode of ['simple', 'advanced', null] as const) {
    test(`the address opens the full page with the mode ${mode ?? 'not stored'}, at ${width} px`, async ({ page }) => {
      await prepare(page, { issues: [PLANNED] }, { width, mode });
      await page.goto(`${dashboard.baseUrl}/work/list`, { waitUntil: 'domcontentloaded' });
      await page.goto(`${dashboard.baseUrl}/issues/PAN-1`, { waitUntil: 'domcontentloaded' });
      await expect(band(page)).toBeVisible({ timeout: 30_000 });
      await expect(page).toHaveURL(FULL_PAGE);
      await expect(issuePage(page).getByRole('heading', { level: 1, name: TITLE })).toBeVisible();
      await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
      if (mode === 'simple') {
        await tab(page, 'Overview').click();
        await picture(page, `planned-${width}`);
      }
      await page.goBack();
      await expect(page).toHaveURL(/\/work\/list/);
    });
  }

  const ACTIONS: Array<[name: string, issue: SeededIssue, button: string, address: string, body: object | undefined, confirm?: string]> = [
    ['Start', PLANNED, 'Start work', '**/api/agents', { issueId: 'PAN-1' }],
    ['Merge', READY, 'Merge to main', '**/api/issues/PAN-1/merge', undefined, 'Merge PAN-1 to main?'],
    ['Get it unstuck', STUCK, 'Recover agent', '**/api/agents/agent-pan-1/recover', undefined],
    ['Fix the findings', CHANGES, 'Tell the agent to fix them', '**/api/agents/agent-pan-1/tell', { message: 'Please address the review findings and get this back to green.' }],
    ['Unpark', PARKED, 'Unpark', '**/api/backlog/sequence/**', undefined],
  ];
  for (const [name, issue, button, address, body, confirm] of ACTIONS) {
    test(`${name}: one press at the top sends one request, at ${width} px`, async ({ page }) => {
      let sent: unknown[] = [];
      await open(page, { issues: [issue] }, { width, routes: async () => { sent = await writes(page, address); } });
      await bandButton(page, button).click();
      if (confirm) {
        const question = page.getByRole('alertdialog', { name: confirm });
        await expect(question).toBeVisible();
        expect(sent).toEqual([]);
        await question.getByRole('button', { name: button, exact: true }).click();
      }
      await sentOnce(page, sent, body);
    });
  }

  test(`a question is answered in its card, at ${width} px`, async ({ page }) => {
    let sent: unknown[] = [];
    await open(page, { issues: [ASKING] }, { width, routes: async () => {
      sent = await writes(page, '**/api/agents/*/answer-question', (route) => route.fulfill({ json: { success: true, deliveryOk: true } }));
    } });
    const card = band(page).getByTestId('question-card-subject');
    await expect(card).toContainText('Which project should open first?');
    await picture(page, `question-${width}`);
    await card.getByRole('button', { name: /The last one/ }).click();
    await card.getByRole('button', { name: 'Send', exact: true }).click();
    await sentOnce(page, sent, { answers: ['The last one'] });
    await expect(band(page).getByTestId('status-narrative')).toHaveText('Your answer was sent');
  });

  test(`a question that stands only on the screen of the agent shows that screen, at ${width} px`, async ({ page }) => {
    await open(page, { issues: [ASKING_ON_SCREEN] }, { width });
    // The seeded screen of the agent.
    await expect(band(page).getByTestId('question-card')).toContainText('Which project should open first?');
    await fits(page, 'the screen of the agent');
  });

  test(`a sign-in and a request of the Flywheel are cards at the top, at ${width} px`, async ({ page }) => {
    await open(page, { issues: [WORKING] }, { width, routes: async () => {
      await page.route('**/api/agent-requests', (route) => route.fulfill({ json: { requests: [SIGN_IN] } }));
      await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: FLYWHEEL }));
    } });
    await expect(band(page).getByTestId('sign-in-request')).toContainText('To create the Slack app');
    await expect(band(page).getByTestId('sign-in-request').getByRole('button', { name: "Open in Overdeck's browser" })).toBeEnabled();
    await expect(band(page).getByText('The Flywheel asks')).toBeVisible();
    await picture(page, `cards-${width}`);
  });

  test(`the message box sends its text, and typed text stays with its issue, at ${width} px`, async ({ page }) => {
    const second = one({ issue: { state: 'in_progress' }, agents: [{ id: 'agent-pan-2' }], derived: { state: 'working', agentLive: true } }, 'PAN-2', 'Show the size of a download');
    let sent: unknown[] = [];
    await open(page, { issues: [WORKING, second] }, { width, routes: async () => {
      sent = await writes(page, '**/api/agents/agent-pan-1/message', (route) => route.fulfill({ json: { success: true, ok: true } }));
    } });
    const box = issuePage(page).locator('[contenteditable="true"]');
    // Conversation, where an issue at work opens, has an input of its own.
    await tab(page, 'Overview').click();
    await expect(issuePage(page).getByTestId('issue-message-dock')).toContainText('To Work agent');
    await box.click();
    await page.keyboard.type('Use the sidebar list');

    await goTo(page, '/issues/PAN-2');
    await expect(issuePage(page).getByRole('heading', { level: 1, name: 'Show the size of a download' })).toBeVisible();
    await tab(page, 'Overview').click();
    await expect(box).toHaveText('');
    await goTo(page, '/issues/PAN-1');
    await expect(issuePage(page).getByRole('heading', { level: 1, name: TITLE })).toBeVisible();
    await tab(page, 'Overview').click();
    await expect(box).toHaveText('Use the sidebar list');

    await box.click();
    await page.keyboard.press('Enter');
    await sentOnce(page, sent, { message: 'Use the sidebar list' });
    await expect(issuePage(page).getByTestId('issue-message-dock')).toContainText('Sent.');
  });

  test(`Latest, the whole story and an open browser tab, at ${width} px`, async ({ page }) => {
    const browserTab = { tabId: 'tab-1', owner: { kind: 'issue', issueId: 'PAN-1' }, navStatus: { _tag: 'Success', url: 'http://localhost:5173/login', title: 'Login' } };
    await open(page, { issues: [WORKING] }, { width, routes: async () => {
      await page.route('**/api/browser/tabs?issue=PAN-1', (route) => route.fulfill({ json: { tabs: [browserTab] } }));
    } });
    await tab(page, 'Overview').click();
    const latest = issuePage(page).getByTestId('drawer-details-latest');
    await expect(latest.getByTestId('work-story').locator('> *').first()).toContainText(STORY.at(-1)!.text);
    await expect(latest).toContainText('started 40m ago');
    await latest.getByRole('link', { name: /Login/ }).click();
    const overlay = page.getByRole('dialog', { name: 'Browser tab' });
    await expect(overlay).toBeVisible();
    await expect(page).toHaveURL(FULL_PAGE);
    await overlay.getByRole('button', { name: 'Back to tabs' }).click();
    await expect(overlay).toHaveCount(0);
    await latest.scrollIntoViewIfNeeded();
    await picture(page, `latest-${width}`);

    await latest.getByRole('button', { name: 'The whole story' }).click();
    await expect(issuePage(page).getByRole('tab', { name: 'Short' })).toHaveAttribute('aria-selected', 'true');
    await expect(issuePage(page).getByTestId('work-story')).toContainText(STORY[0]!.text);
    await picture(page, `short-${width}`);
  });

  test(`who worked on it, what changed, and Get help, at ${width} px`, async ({ page, context }) => {
    const merged = one({
      issue: { state: 'in_review' },
      agents: [agent({ status: 'stopped' }), { id: 'planning-pan-1', role: 'plan', status: 'stopped' }],
      derived: { state: 'merged', pr: { ...PR, state: 'merged', merged: true, reviewState: 'approved' } },
    });
    await context.route('https://github.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>tracker</title>' }));
    await open(page, { issues: [merged] }, { width });
    await tab(page, 'Conversation').click();
    const list = issuePage(page).getByRole('list', { name: 'Who worked on this issue' });
    for (const name of ['Work agent', 'Planner']) await expect(list.getByText(name)).toBeVisible();
    await tab(page, 'Changes').click();
    await expect(issuePage(page).getByTestId('issue-merge-facts').getByRole('link', { name: '#9' })).toHaveAttribute('href', PR.url);

    await issuePage(page).getByTestId('issue-action-overflow-button').click();
    const opened = context.waitForEvent('page');
    await page.getByRole('menuitem', { name: 'Get help' }).click();
    await expect.poll(async () => (await opened).url()).toContain('https://github.com/acme/demo/issues/new?title=%5BHELP%5D%20PAN-1');
  });

  test(`what holds an issue back is named, at ${width} px`, async ({ page }) => {
    const blocker = one({ issue: { hasPlan: true }, derived: { state: 'planned' } }, 'PAN-2', 'Show the size of a download');
    await open(page, { issues: [PLANNED, blocker], constraint: { kind: 'blocked-by', blockers: ['PAN-2'] } }, { width });
    await expect(band(page).getByTestId('issue-band-waits')).toContainText('It waits for PAN-2');
    await band(page).getByRole('button', { name: 'Why it waits' }).click();
    await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true');
    await fits(page, 'why it waits');
  });

  test(`a start that a restart cut off says why, after a reload and in a second tab, at ${width} px`, async ({ page, context }) => {
    const server: Server = { issues: [starting('preparing')] };
    await open(page, server, { width });
    await expect(band(page).getByRole('button', { name: /^Start/ })).toBeDisabled();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(band(page).getByRole('button', { name: /^Start/ })).toBeDisabled({ timeout: 30_000 });

    server.issues = [starting('failed', RESTARTED)];
    // The old seed would show the old start until the stream answers.
    await seedSimplePage(page, server.issues);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const second = await context.newPage();
    await open(second, server, { width });
    for (const each of [page, second]) {
      await expect(issuePage(each).getByRole('alert').filter({ hasText: RESTARTED })).toBeVisible({ timeout: 30_000 });
      await expect(bandButton(each, 'Start work')).toBeEnabled();
    }
    await tab(page, 'Overview').click();
    await picture(page, `failed-start-${width}`);
  });

  test(`a refused start opens its report, at ${width} px`, async ({ page }) => {
    const raw = 'Workspace has uncommitted changes: src/a.ts';
    let sent: unknown[] = [];
    await open(page, { issues: [PLANNED] }, { width, routes: async () => {
      sent = await writes(page, '**/api/agents', (route) => route.fulfill({ status: 422, json: { error: raw } }));
    } });
    await bandButton(page, 'Start work').click();
    await expect(issuePage(page).getByRole('alert').filter({ hasText: 'There are unsaved changes from earlier work.' })).toBeVisible();
    const report = issuePage(page).locator('pre').filter({ hasText: raw });
    await expect(report).toBeHidden();
    await issuePage(page).getByText('Read the report').click();
    await expect(report).toBeVisible();
    await sentOnce(page, sent, { issueId: 'PAN-1' });
    await fits(page, 'the report');
  });

  test(`without the server the button of the top is off, at ${width} px`, async ({ page }) => {
    await open(page, { issues: [PLANNED], unreachable: true }, { width, routes: async () => {
      // A closed stream alone is only a delay; the server is gone when it does not answer either.
      await page.route(/\/api\/(health|version)/, (route) => route.abort());
    } });
    await expect(bandButton(page, 'Start work')).toBeDisabled();
  });
}

test('an issue that no tracker knows says so on the full page', async ({ page }) => {
  await open(page, { issues: [PLANNED] }, { url: '/issues/PAN-404', routes: async () => {
    await page.route('**/api/issues/PAN-404', (route) => route.fulfill({ status: 404, json: { error: 'Issue not found' } }));
  } });
  await expect(band(page).getByTestId('status-narrative-next')).toContainText('No tracker knows PAN-404');
});

test('an issue without a project opens the drawer over Home', async ({ page }) => {
  await prepare(page, { issues: [one({ issue: { hasPlan: true }, derived: { state: 'planned' } }, 'ZZZ-7')] });
  await page.goto(`${dashboard.baseUrl}/issues/ZZZ-7`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('issue-drawer').getByTestId('issue-top-band')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-component="simple-home-page"]')).toBeAttached();
});
