/**
 * PAN-8037: the page Loop is gone, and each of its functions works at its new place, in a real browser.
 *
 * On Home a question, a plan, a permission, a request of the Flywheel and a question of an agent are answered with keys
 * only: each time the next row is selected at once and nothing lands in the message box. The same keys work in the
 * drawer over Home, Board and List. Then the old addresses, the five places that led to Loop, the clicks to a question
 * of the Flywheel, and the acceptance results in Work, Merge.
 *
 * On an isolated dashboard with a seeded store, each test in its own browser context; the spec answers every request that
 * would change something. `npm run build` first. Pictures go to docs/screenshots/pan-8037/, and those of Home also stand
 * in README.md.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WS_METHODS } from '@overdeck/contracts';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pageProblems } from './fixtures/page-sweep.js';
import { minutesAgo, seedSimplePage, snapshotEntry, type SeededIssue } from './fixtures/simple-issue.js';

test.describe.configure({ mode: 'parallel' });
test.setTimeout(120_000);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PICTURES = path.resolve(HERE, '../../../../docs/screenshots/pan-8037');
const STATUS = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8')) as { conversation: object };
const SOON = { timeout: 30_000 };
const WIDTHS = [1440, 390] as const;

const pr = (number: number, over: object = {}) => ({ url: `https://github.com/acme/demo/pull/${number}`, number, state: 'open', reviewState: 'approved', approvedAtHead: true, checks: 'green', mergeable: true, ...over });
const agent = (id: number, over: object = {}) => ({ id: `agent-pan-${id}`, runtime: 'claude-code', model: 'claude-opus-5-5', ...over });
const busy = { issue: { state: 'in_progress' }, derived: { state: 'working', agentLive: true } };

const QUESTION = 'Group the 14 fixes by area, or list them by date?';
const FLYWHEEL_ASKS = 'Start the two fixes for the phone app';
const AGENT_ASKS = 'Delete the 14 merged branches?';

/** The oldest question comes first, so this is also the order of the rows. */
const ISSUES = [
  { id: 'PAN-4', title: 'Group the release notes by area or list them by date', ...busy, agents: [agent(4, {
    pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'],
    pendingAskUserQuestion: { toolUseId: 'tu-4', askedAt: minutesAgo(60), questions: [{ question: QUESTION, options: [{ label: 'By area' }, { label: 'By date' }] }] },
  })] },
  { id: 'PAN-5', title: 'Keep pending requests when the dashboard restarts', ...busy, agents: [agent(5, {
    pendingInputCount: 1, pendingInputKinds: ['exitPlanMode'], pendingProposedPlan: { toolUseId: 'tu-5', askedAt: minutesAgo(50), plan: '# Keep the requests\n\n1. Store them.\n2. Read them at the start.' },
  })] },
  { id: 'PAN-6', title: 'Archive from the command line fails with "Missing origin"', ...busy, agents: [agent(6)] },
  { id: 'PAN-1', title: 'Remember the last open project', issue: { hasPlan: true }, derived: { state: 'planned', planWritten: true } },
  { id: 'PAN-2', title: 'Show the size of a download before it starts', issue: { createdAt: minutesAgo(30) }, derived: { state: 'backlog' } },
  { id: 'PAN-3', title: 'Sort the project list by name', issue: { state: 'in_review' }, derived: { state: 'ready', pr: pr(9) }, agents: [agent(3, { status: 'stopped' })] },
  { id: 'PAN-7', title: 'Retry the merge train after a red required check', issue: { state: 'in_review' }, derived: { state: 'in-review', pr: pr(10, { reviewState: 'none', approvedAtHead: undefined }) }, agents: [agent(7, { status: 'stopped' })] },
  { id: 'PAN-9', title: 'Move the public API docs into their own repository', issue: { state: 'done', status: 'Done', completedAt: minutesAgo(600) }, derived: { state: 'merged', pr: pr(11, { state: 'merged' }) }, agents: [agent(9, { status: 'stopped' })] },
] as unknown as SeededIssue[];

const PERMISSION = { requestId: 'perm-6', agentId: 'agent-pan-6', issueId: 'PAN-6', toolName: 'Bash', description: 'Push the branch', inputPreview: 'git push origin feature/pan-6', createdAt: minutesAgo(40) };
const PROJECT = { key: 'overdeck', name: 'overdeck', path: '/home/dev/overdeck', githubRepo: 'acme/demo', issuePrefixes: ['PAN'], linearTeam: 'PAN' };
const CONVERSATION = { id: 42, name: 'conv-flywheel', title: 'Flywheel', tmuxSession: 'conv-flywheel', status: 'active', cwd: PROJECT.path, sessionAlive: true, harness: 'claude-code', model: 'claude-opus-5-5', createdAt: minutesAgo(600), issueId: null };

interface AgentAsks { id: string; title: string; status: string; answer: string | null; askedAt: string; [key: string]: unknown }
const agentAsks = (id: string, title: string, minutes: number, over: object = {}): AgentAsks => ({
  id, title, askerKind: 'conversation', askerId: 'conv-notes', askerLabel: 'Release notes', askerEnded: false, issueId: null, context: 'Every one of them is on main.',
  choices: [{ label: 'Delete them', effect: 'They are removed here and on GitHub.' }, { label: 'Keep them', effect: 'Nothing changes.' }],
  recommended: 0, careful: false, link: null, allowFreeAnswer: true, askedAt: minutesAgo(minutes), status: 'open', answer: null, lastError: null, ...over,
});

/** One server for a test: an answer changes what it says next. */
interface World {
  issues: SeededIssue[];
  permissions: object[];
  questions: AgentAsks[];
  flywheel: { text: string; at: string } | null;
  /** The Flywheel asks. */
  asks: boolean;
  /** Every request that changes something: its path and what it says. */
  sent: string[];
  /** Paths whose next request fails. */
  refuse: Set<string>;
}
const world = (over: Partial<World> = {}): World => ({
  issues: ISSUES, permissions: [PERMISSION], flywheel: null, asks: true, sent: [], refuse: new Set(),
  questions: [agentAsks('q-0000000a', AGENT_ASKS, 20), agentAsks('q-0000000b', 'Publish the notes today?', 10, { careful: true, context: 'The release is cut tonight.', choices: [{ label: 'Publish', effect: 'Everybody can read them.' }, { label: 'Wait', effect: 'I ask again tomorrow.' }] })],
  ...over,
});

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const flywheelStatus = (server: World) => ({
  ...STATUS, conversation: { ...STATUS.conversation, createdAt: CONVERSATION.createdAt }, inFlight: [],
  lastTick: {
    tick: 41, pick: null, phase: 'watch', inFlight: [], needsYou: server.asks ? FLYWHEEL_ASKS : null, at: minutesAgo(2), messageId: 'm41',
    needsYouItems: server.asks ? [{
      text: FLYWHEEL_ASKS, firstRaisedTick: 39, firstRaisedAt: minutesAgo(30), firstRaisedMessageId: 'm39',
      context: 'Both are planned, and nothing else waits for them. **Should I start them?**', ...(server.flywheel ? { answer: server.flywheel } : {}),
    }] : [],
  },
});

/** What the server does with a request that changes something. */
function change(server: World, pathname: string, body: Record<string, unknown>): object {
  const part = pathname.split('/');
  if (pathname.endsWith('/respond')) server.permissions = [];
  if (pathname.startsWith('/api/questions/')) server.questions = server.questions.map((question) => (question.id === part[3] ? { ...question, status: 'sent', answer: String(body['answer']) } : question));
  if (pathname === '/api/conversations/conv-flywheel/message') server.flywheel = { text: String(body['message']).split('\nAnswer: ')[1] ?? '', at: new Date().toISOString() };
  return { ok: true, success: true, status: 'sent' };
}

async function open(page: Page, server: World, url: string, { width = 1440, theme = 'light' }: { width?: number; theme?: 'light' | 'dark' } = {}): Promise<void> {
  const snapshot = () => ({ ...snapshotEntry(server.issues).data, channelPermissionRequests: server.permissions });
  await seedSimplePage(page, server.issues);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.onMessage((raw) => {
    for (const frame of [JSON.parse(raw.toString()) as Record<string, unknown>].flat()) {
      const answer = (value: unknown) => ws.send(JSON.stringify({ requestId: String(frame['id']), _tag: 'Exit', exit: { _tag: 'Success', value } }));
      if (frame['_tag'] === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
      if (frame['_tag'] !== 'Request') continue;
      if (frame['tag'] === WS_METHODS.getSnapshot) answer(snapshot());
      if (frame['tag'] === WS_METHODS.replayEvents) answer([]);
    }
  }));
  await page.addInitScript((look) => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', look);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, theme);
  const reads: ReadonlyArray<readonly [string | RegExp, () => unknown]> = [
    ['**/api/registered-projects', () => [PROJECT]],
    ['**/api/prerequisites*', () => ({ platform: 'linux', allRequiredFound: true, checks: [], auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } }, backend: { name: 'herdr', available: true, reason: null }, memory: { availableGb: 31.2, warnGb: 4, low: false } })],
    ['**/api/metrics/summary', () => ({ today: { totalCost: 0, agentCount: 1, activeCount: 1, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } })],
    [/\/api\/conversations(\?.*)?$/, () => [CONVERSATION]],
    ['**/api/conversations/conv-flywheel', () => CONVERSATION],
    [/\/api\/conversations\/conv-flywheel\/messages(\?.*)?$/, () => ({ messages: [], workLog: [], streaming: false })],
    ['**/api/conversations/pending-input', () => []],
    ['**/api/questions', () => ({ questions: server.questions, endedIds: [] })],
    ['**/api/flywheel/status', () => flywheelStatus(server)],
    ['**/api/sync-status', () => ({ needed: false, banner: false })],
    ['**/api/settings/conversation-search/status', () => ({ enabled: false })],
    ['**/api/issues/resource-allocated*', () => []],
    [/\/api\/projects\/overdeck\/acceptance(\?.*)?$/, () => ACCEPTANCE],
  ];
  for (const [address, json] of reads) await page.route(address, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: json() }) : route.fallback()));
  await page.route(/\/api\/(agents|questions|conversations|issues)\/?/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const { pathname } = new URL(route.request().url());
    // The Flywheel page says that its conversation was read; that changes nothing.
    if (pathname.endsWith('/read-state')) return route.fulfill({ json: { ok: true } });
    const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    server.sent.push(`${pathname} ${JSON.stringify(body['answers'] ?? body['answer'] ?? body['behavior'] ?? body['feedback'] ?? body['action'] ?? body['message'] ?? body['issueId'] ?? null)}`);
    // Long enough that the next key comes before the answer of the server.
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (server.refuse.delete(pathname)) return route.fulfill({ status: 409, json: { error: 'The agent has another question on its screen now.' } });
    if (pathname.endsWith('/start-planning')) return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"started"}\n\ndata: {"type":"complete"}\n\n' });
    return route.fulfill({ json: change(server, pathname, body) });
  });
  await page.setViewportSize({ width, height: width < 700 ? 844 : 1000 });
  await page.goto(`${dashboard.baseUrl}${url}`, { waitUntil: 'domcontentloaded' });
}

const criterion = (id: string, title: string, status: string) => ({ itemId: 'list', subItemId: `list.${id}`, title, scenarioId: id, status, reason: null, receipt: null, receiptCount: 0, followUps: [] });
const ACCEPTANCE = {
  projectKey: 'overdeck', enabled: true,
  issues: Object.fromEntries(['PAN-3', 'PAN-7'].map((issueId) => [issueId, {
    issueId, status: 'ready', head: { sha: 'a'.repeat(40), source: 'branch' }, replays: [], counts: { passed: 1, failed: 0, absent: 1, stale: 0, unavailable: 0 },
    criteria: [criterion('ac1', 'The list is sorted', 'passed'), criterion('ac2', 'A new project stands at its place', 'absent')],
  }])),
};

const TOP = '[data-testid="issue-top-band"]';
const home = (page: Page): Locator => page.locator('[data-component="home-page"]');
const box = (page: Page): Locator => home(page).locator('[contenteditable="true"]').first();
const row = (page: Page, text: string): Locator => home(page).locator('[data-key-row]').filter({ hasText: text });
const selected = (page: Page): Locator => home(page).locator('[data-selected]');
const drawer = (page: Page): Locator => page.getByTestId('issue-drawer');
const pathOf = (page: Page): string => { const url = new URL(page.url()); return url.pathname + url.search + url.hash; };
const dialogs = (page: Page): Locator => page.locator('[role="dialog"], [role="alertdialog"]').filter({ visible: true });

/** The row alone is selected, it has the focus, and no key went into the message box. */
async function expectSelected(page: Page, text: string): Promise<void> {
  await expect(selected(page)).toHaveCount(1);
  await expect(selected(page)).toContainText(text);
  await expect.poll(() => selected(page).evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await expect(box(page)).toHaveText('');
  await expect(dialogs(page)).toHaveCount(0);
}

/** Nothing in `part` is cut or lies outside of it. */
async function picture(page: Page, name: string, part = 'main'): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => page.evaluate(pageProblems, part)).toEqual([]);
  await page.screenshot({ path: path.join(PICTURES, `${name}.png`), animations: 'disabled' });
}

async function homeReady(page: Page): Promise<void> {
  await expect(row(page, QUESTION)).toBeVisible(SOON);
  await expect(row(page, FLYWHEEL_ASKS)).toBeVisible(SOON);
  await expect(row(page, AGENT_ASKS)).toBeVisible(SOON);
  // Every source of the list has answered, so its number stands there.
  await expect(home(page).getByTestId('needs-you-gap')).toHaveCount(0, SOON);
}

for (const width of WIDTHS) {
  for (const theme of ['light', 'dark'] as const) {
    test(`Home at ${width} px, ${theme}: each kind of question is answered with keys only, and the next row is selected`, async ({ page }) => {
      const server = world();
      await open(page, server, '/', { width, theme });
      await homeReady(page);
      await picture(page, `home-${width}-${theme}`);

      const keys = page.keyboard;
      const choice = () => selected(page).getByTestId('agent-question-choice');
      const answers: Record<string, () => Promise<void>> = {
        [QUESTION]: async () => { await keys.press('1'); await keys.press('Enter'); },
        'Keep pending requests': () => keys.press('a'),
        'git push origin feature/pan-6': () => keys.press('a'),
        [FLYWHEEL_ASKS]: async () => { await keys.press('r'); await keys.type('Yes, both'); await keys.press('Enter'); },
        // Enter opens the question; the digit goes to the choice, and Enter sends it.
        [AGENT_ASKS]: async () => {
          await keys.press('Enter');
          await expect(choice().first()).toBeVisible();
          await keys.press('1');
          await expect(choice().first()).toBeFocused();
          await keys.press('Enter');
        },
        // A careful question takes one more key.
        'Publish the notes today?': async () => {
          await keys.press('Enter');
          await expect(choice().first()).toBeVisible();
          await keys.press('2');
          await keys.press('Enter');
          await expect(selected(page).getByRole('button', { name: 'Confirm: Wait' })).toBeVisible();
          await picture(page, `home-careful-${width}-${theme}`);
          await keys.press('a');
        },
      };
      const shown = await home(page).getByTestId('home-needs-you-row').or(home(page).getByTestId('agent-question-card')).allInnerTexts();
      const order = shown.map((text) => Object.keys(answers).find((asked) => text.includes(asked)) ?? text);
      expect([...order].sort()).toEqual(Object.keys(answers).sort());

      await keys.press('ArrowDown');
      for (const [index, asked] of order.entries()) {
        await expectSelected(page, asked);
        if (index === 0) await picture(page, `home-selected-${width}-${theme}`);
        await answers[asked]!();
        // At once after an answer: it must reach no message box, and it is no key of a row.
        if (index < order.length - 1) await keys.press('x');
      }
      // Nothing without an answer is left, so nothing is selected.
      await expect(selected(page)).toHaveCount(0);
      await expect(box(page)).toHaveText('');
      await expect(row(page, FLYWHEEL_ASKS).getByRole('status')).toContainText('Sent');
      expect([...server.sent].sort()).toEqual([
        '/api/agents/agent-pan-4/answer-question ["By area"]',
        '/api/agents/agent-pan-5/plan-action "approve-manual"',
        '/api/agents/agent-pan-6/permissions/perm-6/respond "allow"',
        expect.stringMatching(/^\/api\/conversations\/conv-flywheel\/message .*Answer: Yes, both"$/),
        '/api/questions/q-0000000a/answer "Delete them"',
        '/api/questions/q-0000000b/answer "Wait"',
      ]);
    });
  }

  test(`the drawer at ${width} px takes the same keys, over Home, Board and List`, async ({ page }) => {
    const server = world();
    await open(page, server, '/', { width });
    await homeReady(page);
    const band = drawer(page).getByTestId('issue-top-band');
    const keys = page.keyboard;

    await row(page, QUESTION).getByRole('link', { name: /Group the release notes/ }).click();
    await expect(band.getByTestId('question-card-subject')).toBeVisible(SOON);
    await picture(page, `drawer-question-${width}`, TOP);
    await keys.press('2');
    await expect(band.getByRole('button', { name: /By date/ })).toHaveAttribute('aria-pressed', 'true');
    await keys.press('Enter');
    await expect.poll(() => server.sent).toEqual(['/api/agents/agent-pan-4/answer-question ["By date"]']);
    await keys.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
    await expect(box(page)).toHaveText('');

    await row(page, 'Archive from the command line').getByRole('link', { name: /Archive from the command line/ }).click();
    await expect(band).toContainText('git push origin feature/pan-6', SOON);
    await picture(page, `drawer-permission-${width}`, TOP);
    await keys.press('a');
    await expect.poll(() => server.sent.at(-1)).toBe('/api/agents/agent-pan-6/permissions/perm-6/respond "allow"');

    // Beside the drawer, what another issue asks has its own window.
    server.permissions = [];
    server.issues = ISSUES.filter(({ id }) => id === 'PAN-5');
    await open(page, server, '/work/board', { width });
    await page.getByTestId('issue-card-PAN-5').getByText('Keep pending requests').first().click({ timeout: 30_000 });
    await expect(band.getByTestId('question-card-subject')).toBeVisible(SOON);
    await picture(page, `drawer-plan-${width}`, TOP);
    await keys.press('r');
    await expect(band.getByLabel('Ask for changes')).toBeFocused();
    await keys.type('Also keep the drafts');
    await keys.press('Enter');
    await expect.poll(() => server.sent.at(-1)).toBe('/api/agents/agent-pan-5/plan-action "Also keep the drafts"');

    // The List: the question had its window there, and the person closed it.
    server.issues = ISSUES.slice(0, 1);
    // It has the focus as soon as it is on the page, or the first key would be lost.
    await page.addInitScript(() => {
      const watch = new MutationObserver(() => {
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog) return;
        watch.disconnect();
        Object.assign(window, { focusAtOnce: dialog.contains(document.activeElement) });
      });
      watch.observe(document, { childList: true, subtree: true });
    });
    await open(page, server, '/work/list', { width });
    await expect(dialogs(page)).toHaveCount(1, SOON);
    expect(await page.evaluate(() => (window as unknown as { focusAtOnce: boolean }).focusAtOnce)).toBe(true);
    await keys.press('Escape');
    await expect(dialogs(page)).toHaveCount(0);
    await page.locator('[data-component="issue-row"][data-issue-id="PAN-4"]').getByText('Group the release notes').click({ timeout: 10_000 });
    await expect(band.getByTestId('question-card-subject')).toBeVisible(SOON);
    await keys.press('1');
    await keys.press('Enter');
    await expect.poll(() => server.sent.at(-1)).toBe('/api/agents/agent-pan-4/answer-question ["By area"]');
  });
}

test('an answer that did not arrive comes back with its text, and can be sent again', async ({ page }) => {
  const server = world();
  server.refuse = new Set(['/api/agents/agent-pan-4/answer-question', '/api/conversations/conv-flywheel/message']);
  await open(page, server, '/');
  await homeReady(page);
  const keys = page.keyboard;
  await keys.press('ArrowDown');
  await keys.press('r');
  await keys.type('By team');
  await keys.press('Enter');
  await expectSelected(page, 'Keep pending requests');
  await expect(row(page, QUESTION).getByRole('alert')).toContainText('The agent has another question on its screen now.');
  await expect(row(page, QUESTION).getByLabel('Your answer')).toHaveValue('By team');
  // The person stays where they are, and one key goes back.
  await expectSelected(page, 'Keep pending requests');
  await picture(page, 'home-refused-1440');
  await keys.press('k');
  await expectSelected(page, QUESTION);
  await keys.press('Enter');
  await expect(row(page, QUESTION)).toHaveCount(0);
  expect(server.sent).toEqual(Array(2).fill('/api/agents/agent-pan-4/answer-question ["By team"]'));

  // The request of the Flywheel is the last row, so the question before it is the next one.
  for (let row = 0; row < 4; row++) await keys.press('j');
  await expectSelected(page, FLYWHEEL_ASKS);
  await keys.press('r');
  await keys.type('Yes');
  await keys.press('Enter');
  await expectSelected(page, 'Publish the notes today?');
  await expect(row(page, FLYWHEEL_ASKS).getByRole('alert')).toBeVisible();
  await expect(row(page, FLYWHEEL_ASKS).getByLabel('Your answer to the Flywheel')).toHaveValue('Yes');
  await keys.press('j');
  await keys.press('Enter');
  await expect(row(page, FLYWHEEL_ASKS).getByRole('status')).toContainText('Sent');
  expect(server.sent).toHaveLength(4);
});

test('Home starts and plans with S, opens with Enter, and without a selected row the letters go to the message box', async ({ page }) => {
  const server = world({ questions: [], asks: false, permissions: [], issues: ISSUES.slice(3) });
  await open(page, server, '/');
  await expect(row(page, 'Remember the last open project')).toBeVisible(SOON);
  const keys = page.keyboard;
  // A click selects nothing: an "s" after it is a letter.
  await home(page).getByRole('heading', { level: 1 }).click();
  await keys.type('sort');
  await expect(box(page)).toHaveText('sort');
  await expect(selected(page)).toHaveCount(0);
  for (let i = 0; i < 4; i++) await keys.press('Backspace');

  const goTo = async (title: string): Promise<void> => {
    await keys.press('ArrowDown');
    for (let i = 0; i < 12 && !(await selected(page).innerText()).includes(title); i++) await keys.press('ArrowDown');
    await expectSelected(page, title);
  };
  await goTo('Remember the last open project');
  await keys.press('s');
  await expect.poll(() => server.sent).toEqual(['/api/agents "PAN-1"']);
  await keys.press('Escape');
  await expect(selected(page)).toHaveCount(0);

  await goTo('Show the size of a download');
  await keys.press('s');
  const plan = page.getByRole('dialog', { name: 'Plan: PAN-2' });
  await expect(plan).toBeVisible();
  await plan.getByRole('button', { name: 'Plan it, then build it by itself' }).press('Enter');
  await expect.poll(() => server.sent.at(-1)).toMatch(/^\/api\/issues\/PAN-2\/start-planning /);
  await expect(plan).toHaveCount(0);

  await expect(home(page).getByRole('heading', { name: 'Finished this week' })).toBeVisible();
  await keys.press('Escape');
  await goTo('Move the public API docs');
  await keys.press('Enter');
  await expect(drawer(page)).toHaveAccessibleName('Issue PAN-9');
});

test('an issue of the List starts with J, Enter and S', async ({ page }) => {
  const server = world({ questions: [], asks: false, permissions: [], issues: ISSUES.slice(3, 4) });
  await open(page, server, '/work/list?phase=planned');
  await expect(page.locator('[data-component="issue-row"][data-issue-id="PAN-1"]')).toBeVisible(SOON);
  await page.keyboard.press('j');
  await page.keyboard.press('Enter');
  await expect(drawer(page).getByTestId('issue-top-band').getByRole('button', { name: 'Start work' })).toBeVisible(SOON);
  await page.keyboard.press('s');
  await expect.poll(() => server.sent).toEqual(['/api/agents "PAN-1"']);
});

for (const old of ['/loop', '/work/loop']) {
  test(`${old} leads to Home with its project, and Back leaves it`, async ({ page }) => {
    await open(page, world(), '/work/board');
    await expect(page.getByTestId('issue-card-PAN-1')).toBeVisible(SOON);
    await page.goto(`${dashboard.baseUrl}${old}?project=overdeck&q=notes`, { waitUntil: 'domcontentloaded' });
    await expect(row(page, QUESTION)).toBeVisible(SOON);
    expect(pathOf(page)).toBe('/?project=overdeck');
    await expect(home(page).getByRole('button', { name: /overdeck/ }).first()).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId('issue-card-PAN-1')).toBeVisible(SOON);
    expect(new URL(page.url()).pathname).toBe('/work/board');
  });
}

test('the places that led to Loop lead to Home and to Work, Merge', async ({ page }) => {
  // Six cards fit on the strip.
  const asking = [21, 22, 23, 24, 25].map((id) => ({ ...ISSUES[0]!, id: `PAN-${id}`, title: `Show the notes of week ${id}`, agents: [{ ...ISSUES[0]!.agents![0]!, id: `agent-pan-${id}` }] }));
  await open(page, world({ issues: [...ISSUES, ...asking] }), '/work/board?project=overdeck');
  await expect(page.getByTestId('work-tabs')).toBeVisible(SOON);
  await expect(page.getByTestId('work-tabs').getByRole('tab')).not.toContainText(['Loop']);
  const more = page.getByTestId('needs-you-strip-more');
  await expect(more).toHaveText(/^\+\d+ more on Home$/, SOON);
  await more.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(PICTURES, 'board-more-on-home-1440.png'), animations: 'disabled' });
  await more.click();
  await expect(home(page)).toBeVisible();
  expect(pathOf(page)).toBe('/?project=overdeck');
  await expect(home(page).getByText('Open the loop')).toHaveCount(0);
  await expect(page.getByTestId('home-keys-line')).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('work-tabs')).toBeVisible();
  await page.keyboard.press('g');
  await page.keyboard.press('l');
  await expect(home(page)).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('work-tabs')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+K');
  await page.getByPlaceholder('Search Overdeck').fill('loop');
  await page.getByRole('option', { name: /Open Home/ }).click();
  await expect(home(page)).toBeVisible();
});

test('"Acceptance in Work" shows the results of a pull request that is not ready, without another click', async ({ page }) => {
  await open(page, world({ issues: ISSUES.filter(({ id }) => id === 'PAN-7'), permissions: [], questions: [], asks: false }), '/command-deck/overdeck');
  await page.getByTestId('project-overview-acceptance').click(SOON);
  await expect.poll(() => pathOf(page)).toBe('/work/merge?project=overdeck#not-ready');
  const part = page.locator('#not-ready');
  await expect(part).toBeInViewport();
  await expect(part.getByTestId('acceptance-summary')).toBeVisible(SOON);
});

for (const width of WIDTHS) {
  for (const theme of ['light', 'dark'] as const) {
    test(`Work, Merge at ${width} px, ${theme}, shows the acceptance results and asks before it merges`, async ({ page }) => {
      // Nothing asks here: a question has its own window over Work.
      const server = world({ permissions: [], issues: ISSUES.slice(3) });
      await open(page, server, '/work/merge?project=overdeck#not-ready', { width, theme });
      await expect(page.getByTestId('acceptance-summary')).toHaveCount(2, SOON);
      await picture(page, `work-merge-${width}-${theme}`);
      await page.getByTestId('merge-btn-PAN-3').click();
      await expect(page.getByRole('alertdialog', { name: 'Merge PAN-3 to main?' })).toBeVisible();
      expect(server.sent).toEqual([]);
    });
  }
}

test('? names the keys of Home, and those of the drawer while it is open', async ({ page }) => {
  await open(page, world(), '/');
  await homeReady(page);
  // Without a selected row, "?" is a letter for the message box.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('?');
  const list = page.getByRole('dialog');
  await expect(list).toContainText('Home: next item');
  await expect(list).not.toContainText('Issue drawer: type a reply');
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await row(page, QUESTION).getByRole('link', { name: /Group the release notes/ }).click();
  await expect(drawer(page)).toBeVisible();
  await page.keyboard.press('?');
  const over = page.getByRole('dialog').filter({ hasText: 'Issue drawer: type a reply' });
  await expect(over).toBeVisible();
  await expect(over).toContainText('Home: next item');
});

/** The clicks of the table in the PRD: "Today" is what it took with the page Loop. */
const REACHED: ReadonlyArray<{ from: string; url: string; today: number; clicks: number; more?: true; way: (page: Page) => Locator[]; field: (page: Page) => Locator }> = [
  { from: 'Home', url: '/', today: 1, clicks: 1, way: () => [], field: home },
  { from: 'the top bar', url: '/activity', today: 2, clicks: 2, way: (page) => [page.getByTestId('flywheel-needs-you-indicator')], field: (page) => page.getByTestId('needs-you-panel') },
  { from: 'the card on the Board', url: '/work/board', today: 2, clicks: 2, way: (page) => [page.getByTestId('needs-you-strip-row').filter({ hasText: FLYWHEEL_ASKS }).getByRole('button', { name: 'Open' })], field: (page) => page.getByTestId('flywheel-needs-you') },
  { from: '"+N more on Home"', url: '/work/board', today: 3, clicks: 2, more: true, way: (page) => [page.getByTestId('needs-you-strip-more')], field: home },
  { from: 'Flywheel in the left column', url: '/activity', today: 2, clicks: 2, way: (page) => [page.getByRole('navigation').getByRole('button', { name: /^Flywheel/ }).or(page.getByRole('navigation').getByRole('link', { name: /^Flywheel/ })).first()], field: (page) => page.getByTestId('flywheel-needs-you') },
];
for (const { from, url, today, clicks, more, way, field } of REACHED) {
  test(`a question of the Flywheel is answered from ${from} with ${clicks} clicks, and it took ${today}`, async ({ page }) => {
    const server = world({ issues: ISSUES.slice(3), permissions: [], questions: more ? Array.from({ length: 7 }, (_, index) => agentAsks(`q-1000000${index}`, `Question ${index + 1} about the notes?`, 90 + index)) : [] });
    await open(page, server, url);
    let count = 0;
    const click = async (target: Locator) => { count++; await target.click(SOON); };
    for (const step of way(page)) await click(step);
    await click(field(page).getByLabel('Your answer to the Flywheel').first());
    await page.keyboard.type('Yes, start both');
    await page.keyboard.press('Enter');
    await expect(field(page).getByRole('status').filter({ hasText: 'Sent, the Flywheel answers in its next look' }).first()).toBeVisible();
    expect(server.sent).toHaveLength(1);
    expect(count).toBe(clicks);
    expect(clicks).toBeLessThanOrEqual(today);
  });
}
