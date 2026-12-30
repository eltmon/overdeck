/**
 * PAN-8030: the tab "Folder" of an issue in a real browser. It has everything that the page "Terminal and plan" had:
 * git, the app, the terminals, the ways to open the folder, the notes and the time lapse. Every way to the old page
 * leads to it, also from the full page of the same issue on another tab, and a folder without an issue keeps its page.
 *
 * Runs against an isolated dashboard (its own temp `OVERDECK_HOME`, never the live one on :3011) in a fresh browser
 * context for each test. Every API that the tab uses is mocked here, so no press starts, stops or merges anything.
 * `npm run build` first: the fixture serves the built frontend. With PAN_8030_SCREENSHOTS=1 the pictures go to
 * docs/screenshots/pan-8030/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOnIssues } from './fixtures/left-lists.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { minutesAgo, snapshotEntry, type SeededIssue } from './fixtures/simple-issue.js';

const LIST = '/api/workspace-registry';
const LONG_TITLE = 'Remember the last open project of every window, also after a restart of the whole computer and also when the project was renamed in between';
const LONG_BRANCH = 'feature/abc-1-remember-the-last-open-project-of-every-window-also-after-a-restart-of-the-whole-computer';

const QUESTION = {
  toolUseId: 'tu-1',
  askedAt: minutesAgo(3),
  questions: [{
    question: 'Which project should open first?',
    context: 'Both are open now.',
    options: ['The last one', 'The first in the list', 'The newest', 'Ask every time'].map((label) => ({ label, description: 'It also says what happens to the projects that are open now, and what a restart changes for each of them.' })),
  }],
};

const working = (id: string, title: string, over: object = {}): SeededIssue => ({
  id, title, issue: { state: 'in_progress', description: 'It should open the project that was open last.' },
  derived: { state: 'working', agentLive: true } as SeededIssue['derived'],
  agents: [{ id: `agent-${id.toLowerCase()}`, ...over }],
});
const calm: SeededIssue[] = [
  working('ABC-1', 'Remember the last open project'),
  // The same issue without a folder: the tab strip of both is compared.
  working('ABC-2', 'Remember the last open project'),
  working('ABC-3', 'Apple Pay at checkout'),
  working('ABC-4', 'Apple Pay at checkout'),
  { id: 'ABC-6', title: 'Nobody works on this one', issue: { state: 'todo' }, derived: { state: 'backlog' } as SeededIssue['derived'] },
];
/** Only its own test has it: on every other page the window of the question would open. */
const asking = [
  working('ABC-5', LONG_TITLE, { hasPendingQuestion: true, pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: QUESTION }),
];

const row = (id: string, issueId: string | null, extra: object = {}) => ({
  id, projectId: 'api', kind: issueId ? 'issue' : 'scratch', origin: issueId ? 'pipeline' : 'operator', name: issueId ? `feature-${issueId.toLowerCase()}` : 'notes',
  issueId, isFavorite: false, isArchived: false, title: null, lastAccessedAt: Date.now() - 60_000, memoryPhase: null, projectName: 'api', ...extra,
});
const registry = [
  // Newest, so "Run workspace command" acts on it. Over two projects, so Workspaces lists it.
  row('ws-one', 'ABC-1', { lastAccessedAt: Date.now(), title: 'Remember the last open project', memberProjects: ['api', 'web'], pipeline: { state: 'working', landedCount: 0, requiredCount: 2, agentLive: true } }),
  row('ws-three', 'ABC-3'),
  row('ws-five', 'ABC-5'),
  row('ws-six', 'ABC-6'),
  row('ws-orphan', 'XYZ-9', { title: 'Move the old invoices' }),
  row('ws-notes', null),
];

const member = (key: string, isHome: boolean) => ({
  key, isHome, defaultBranch: 'main', targetBranch: 'main', state: 'ready', baseSha: 'b', head: 'h', prUrl: null, adopted: false, branch: 'feature/abc-3',
  path: `/w/${key}`, repo: `/w/${key}`, blockers: [], comparison: { base: 'b', head: 'h', files: 1, additions: 1, deletions: 1 },
});

const gitOf = (id: string) => ({
  branch: id === 'ws-five' ? LONG_BRANCH : 'feature/abc-1', detached: false, dirtyFiles: 2, ahead: 1, behind: 0, hasUpstream: true,
  upstreamRef: id === 'ws-five' ? `origin/${LONG_BRANCH}` : 'origin/feature/abc-1', recentRemoteCommits: [], fetchedAt: Date.now() - 120_000, fetchFailed: false,
  target: id === 'ws-notes' ? null : { branch: 'main', behind: 3 },
});
const NOTES = {
  headline: 'The last project is stored.',
  status: { headline: 'The last project is stored.', summary: 'The start reads it before the list is sorted.', phase: 'building', confidence: 0.9, nextSteps: ['Check a renamed project'] },
  observations: ['Wrote a test that shows the problem', 'Stored the last project', 'Checked it after a restart'].map((summary, index) => ({ id: `o${index}`, timestamp: minutesAgo(30 - index * 9), summary, actionStatus: null })),
};
const SCREEN = '\u001b[1m> Run the tests of the project list\u001b[0m\r\n\r\n  12 passed (12)\r\n\r\n\u001b[32mAll tests pass.\u001b[0m I look at the settings page next.\r\n\r\n> ';

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
// One dashboard for each worker; the tests share nothing.
test.describe.configure({ mode: 'parallel' });
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

interface OpenOptions { theme?: 'light' | 'dark'; width?: number; listFails?: boolean; issues?: SeededIssue[] }

/** A new browser context with the fixture behind it, on `address`. `sent` lists each request to the folder's routes. */
async function open(browser: Browser, address: string, { theme = 'light', width = 1440, listFails = false, issues = calm }: OpenOptions = {}): Promise<{ page: Page; sent: string[] }> {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 1000 } });
  const page = await context.newPage();
  const sent: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith(LIST) || url.pathname.startsWith('/api/terminals/') || url.pathname.endsWith('/sync-main')) sent.push(`${request.method()} ${url.pathname}${url.search}`);
  });
  await page.addInitScript(({ theme: t, entry }) => {
    localStorage.setItem('overdeck.ui.theme', t);
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { theme, entry: snapshotEntry(issues) });
  await openOnIssues(page, ['', '__all-projects__', 'api', 'web'], { workspacesOpen: true });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => {
    ws.onMessage((raw) => {
      for (const frame of [JSON.parse(raw.toString()) as Record<string, unknown>].flat()) {
        const succeed = (value: unknown) => ws.send(JSON.stringify({ requestId: String(frame['id']), _tag: 'Exit', exit: { _tag: 'Success', value } }));
        if (frame['_tag'] === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
        if (frame['_tag'] === 'Request' && frame['tag'] === WS_METHODS.getSnapshot) succeed(snapshotEntry(issues).data);
        if (frame['_tag'] === 'Request' && frame['tag'] === WS_METHODS.replayEvents) succeed([]);
      }
    });
  });
  await page.routeWebSocket(/\/ws\/terminal/, (ws) => {
    const data = new URL(ws.url()).searchParams.get('session') === 'ws-run-1' ? 'Ready on http://localhost:3000\r\n' : SCREEN;
    ws.send(`\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data })}`);
  });
  await pollStatusRoutes(page);
  await pollNeedsYouRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 0, agentCount: 0, activeCount: 0, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [
    { key: 'api', name: 'api', path: '/w/api', githubRepo: 'acme/api', issuePrefixes: ['ABC'] },
    { key: 'web', name: 'web', path: '/w/web' },
  ] }));
  await page.route(/\/api\/issues\/XYZ-9$/, (route) => route.fulfill({ status: 404, json: { error: 'not found' } }));
  await page.route(/\/api\/issues\/[A-Z]+-\d+\/members$/, (route) => {
    const issueId = new URL(route.request().url()).pathname.split('/')[3]!;
    const several = issueId === 'ABC-3' || issueId === 'ABC-4';
    return route.fulfill({ json: { issueId, home: 'api', landedCount: 0, requiredCount: several ? 2 : 1, blockers: [], members: several ? [member('api', true), member('web', false)] : [] } });
  });
  await page.route(/\/api\/issues\/[A-Z]+-\d+\/conversations$/, (route) => route.fulfill({ json: { conversations: [] } }));
  await page.route(/\/api\/issues\/[A-Z]+-\d+\/sync-main$/, (route) => route.fulfill({ json: { success: true } }));
  await page.route('**/api/agents/*/conversation?*', (route) => route.fulfill({ json: { messages: [], workLog: [], streaming: false } }));
  await page.route(/\/api\/pipeline\/membership\?/, (route) => route.fulfill({ json: {} }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/questions', (route) => route.fulfill({ json: { questions: [], endedIds: [] } }));
  await page.route('**/api/terminals/ws-run-1', (route) => route.fulfill({ json: { success: true } }));
  await page.route(/\/api\/workspace-registry(\?.*)?$/, (route) => (listFails ? route.fulfill({ status: 500, json: { error: 'no answer' } }) : route.fulfill({ json: { workspaces: registry } })));
  await page.route(/\/api\/workspace-registry\/ws-[a-z]+(\/[a-z-]+)?(\?.*)?$/, (route) => {
    const [, , , id, action] = new URL(route.request().url()).pathname.split('/');
    const entry = registry.find((candidate) => candidate.id === id)!;
    if (!action) {
      return route.fulfill({ json: {
        id, projectId: 'api', kind: entry.kind, name: entry.name, path: `/w/api/workspaces/${entry.name}`, issueId: entry.issueId, layoutConfig: null, title: entry.title, isFavorite: false,
        isGitRepository: true, runCommand: 'npm run dev', runCommandDefault: null, runCommandOptions: [], openInEditorConfigured: true,
      } });
    }
    if (action === 'git') return route.fulfill({ json: { git: gitOf(id!) } });
    if (action === 'memory') return route.fulfill({ json: NOTES });
    if (action === 'run') return route.fulfill({ json: { sessionName: 'ws-run-1', command: 'npm run dev' } });
    return route.fulfill({ json: { success: true } });
  });
  await page.goto(`${dashboard.baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.fonts.ready);
  return { page, sent };
}

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8030');
const shot = (page: Page, file: string) => page.screenshot({ path: process.env['PAN_8030_SCREENSHOTS'] ? path.join(PICTURES, file) : test.info().outputPath(file), animations: 'disabled' });

const LOAD = { timeout: 30_000 };
const main = (page: Page) => page.locator('main');
const drawer = (page: Page) => page.getByTestId('issue-drawer');
const addressOf = (page: Page) => { const url = new URL(page.url()); return url.pathname + url.search; };
const pageOf = (issueId: string, tab: string) => `/command-deck/api/${issueId}?tab=${tab}`;
const folderTab = (root: Locator) => root.locator('[data-section="DrawerTabs"]').getByRole('tab', { name: 'Folder' });

async function onFolder(page: Page, issueId = 'ABC-1'): Promise<void> {
  await expect(folderTab(main(page))).toHaveAttribute('aria-selected', 'true', LOAD);
  await expect(main(page).getByTestId('workspace-band-git-target')).toHaveText('3 commits behind main', LOAD);
  await expect(drawer(page)).toHaveCount(0);
  expect(addressOf(page)).toBe(pageOf(issueId, 'folder'));
}

/** Nothing scrolls sideways, and no part of the tab ends outside the page. A terminal has its own scroller. */
async function fits(page: Page, root: Locator): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  expect(await root.evaluate((element) => {
    const right = element.getBoundingClientRect().right;
    const parts = [element, ...element.querySelectorAll('[data-component="issue-detail"], [data-testid="folder-tab"], [data-testid="folder-tab"] *')].filter((part) => !part.closest('.xterm'));
    const scrolls = parts.filter((part) => part.scrollWidth > part.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(part).overflowX));
    const outside = parts.filter((part) => part.checkVisibility() && part.getBoundingClientRect().right > right + 0.5);
    return [...scrolls, ...outside].map((part) => part.outerHTML.slice(0, 140));
  })).toEqual([]);
}

/** The output of the app can be read without scrolling: at least most of its terminal is on screen. */
async function runInView(root: Locator): Promise<void> {
  await expect(root.getByTestId('workspace-view-run-terminal').locator('.xterm')).toBeInViewport({ ratio: 0.6, timeout: 5_000 });
}

async function runFromPalette(page: Page): Promise<void> {
  await page.keyboard.press('Control+k');
  await page.getByPlaceholder('Search commands, issues, conversations, memory…').fill('run workspace command');
  // The run opens the folder after its answer. Without this wait a next press can come before that, and is then undone.
  const opened = page.evaluate(() => new Promise<void>((resolve) => {
    window.addEventListener('overdeck:issue-address', () => resolve(), { once: true });
  }));
  await page.getByRole('option', { name: /Run workspace command/ }).click();
  await opened;
}

for (const width of [1440, 390]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`every function of the folder works in the tab at ${width} px (${theme})`, async ({ browser }) => {
      const { page, sent } = await open(browser, pageOf('ABC-1', 'folder'), { width, theme });
      const root = main(page);
      await onFolder(page);
      await expect(root.getByTestId('folder-agent-terminal').locator('.xterm')).toBeVisible();
      await expect(root.getByTestId('folder-tab')).toContainText('The last project is stored.');
      // The live terminal is the input of the session.
      await expect(root.getByTestId('issue-message-dock')).toHaveCount(0);
      await fits(page, root);
      await page.waitForTimeout(500);
      await shot(page, `folder-page-${width}-${theme}.png`);

      const press = async (testId: string, request: string) => {
        const before = sent.filter((entry) => entry === request).length;
        await root.getByTestId(testId).click();
        await expect.poll(() => sent.filter((entry) => entry === request).length, { message: `${testId} sends ${request}` }).toBe(before + 1);
      };
      await expect(root.getByTestId('workspace-band-git-pull')).toHaveText('Update from main');
      await press('workspace-band-git-pull', 'POST /api/issues/ABC-1/sync-main');
      // The update reads the git state again, with a fetch; then Refresh does the same on its own.
      await expect.poll(() => sent.filter((entry) => entry === `GET ${LIST}/ws-one/git?fetch=refresh`).length).toBe(1);
      await press('workspace-band-git-refresh', `GET ${LIST}/ws-one/git?fetch=refresh`);
      await press('workspace-band-open-file-manager', `POST ${LIST}/ws-one/open`);
      await press('workspace-band-open-editor', `POST ${LIST}/ws-one/open`);
      await root.getByTestId('workspace-band-run-edit').click();
      await root.getByTestId('workspace-band-run-input').fill('bun dev');
      await press('workspace-band-run-save', `PUT ${LIST}/ws-one/run-command`);
      await press('workspace-band-run-start', `POST ${LIST}/ws-one/run`);
      // The app gets its own terminal; the agent keeps its one.
      await expect(root.getByTestId('workspace-view-run-terminal').locator('.xterm')).toBeVisible();
      await expect(root.getByTestId('folder-agent-terminal').locator('.xterm')).toBeVisible();
      // Before anything scrolls here: the run itself brings the terminal of the app into view.
      await runInView(root);
      await fits(page, root);
      await page.waitForTimeout(500);
      await shot(page, `running-page-${width}-${theme}.png`);
      await press('workspace-band-run-stop', 'DELETE /api/terminals/ws-run-1');
      await expect(root.getByTestId('workspace-view-run-terminal')).toHaveCount(0);

      await root.getByTestId('folder-timelapse').click();
      await expect(page.getByText('Timelapse · feature-abc-1').first()).toBeAttached();
      await expect(root.getByTestId('folder-tab')).not.toBeVisible();
      await page.context().close();
    });
  }
}

test('at 390 px "Folder" adds no line to the tabs, with and without Repositories', async ({ browser }) => {
  const lines = async (issueId: string, folder: number) => {
    const { page } = await open(browser, pageOf(issueId, 'overview'), { width: 390 });
    const strip = main(page).getByTestId('drawer-tabs');
    await expect(strip.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true', LOAD);
    await expect(strip.getByRole('tab', { name: 'Repositories' })).toHaveCount(issueId === 'ABC-3' || issueId === 'ABC-4' ? 1 : 0);
    await expect(strip.getByRole('tab', { name: 'Folder' })).toHaveCount(folder);
    await expect(strip.getByRole('tab', { name: 'Skills' })).toBeVisible();
    await fits(page, main(page));
    if (folder) await shot(page, `tabs-${issueId === 'ABC-3' ? 'with' : 'without'}-repositories-390-light.png`);
    const count = await strip.evaluate((element) => new Set([...element.querySelectorAll('[role="tab"]')].map((tab) => Math.round(tab.getBoundingClientRect().top))).size);
    await page.context().close();
    return count;
  };
  const [one, oneWithout, several, severalWithout] = await Promise.all([lines('ABC-1', 1), lines('ABC-2', 0), lines('ABC-3', 1), lines('ABC-4', 0)]);
  expect({ one, several }).toEqual({ one: oneWithout, several: severalWithout });
});

for (const theme of ['light', 'dark'] as const) {
  test(`under a long question at 390 px the page scrolls to the notes (${theme})`, async ({ browser }) => {
    const { page } = await open(browser, pageOf('ABC-5', 'folder'), { width: 390, theme, issues: asking });
    const root = main(page);
    await expect(root.getByTestId('question-card-subject').getByRole('button', { name: /Ask every time/ })).toBeAttached(LOAD);
    const note = root.getByText('Checked it after a restart');
    await expect(note).toBeAttached(LOAD);
    await expect(note).not.toBeInViewport();
    await shot(page, `long-question-top-390-${theme}.png`);
    // The wheel stands over the sentence of the top band, which no inner list scrolls.
    await root.getByTestId('status-narrative').hover();
    await expect(async () => {
      await page.mouse.wheel(0, 400);
      await expect(note).toBeInViewport({ ratio: 1, timeout: 500 });
    }).toPass({ timeout: 15_000 });
    await fits(page, root);
    await shot(page, `long-question-notes-390-${theme}.png`);
    await page.context().close();
  });
}

for (const width of [1440, 390]) {
  test(`after Run, Restart, "Already running" and the palette command the terminal of the app is in view at ${width} px`, async ({ browser }) => {
    const { page } = await open(browser, pageOf('ABC-1', 'folder'), { width });
    const root = main(page);
    await onFolder(page);
    await expect(root.getByTestId('folder-agent-terminal').locator('.xterm')).toBeVisible();
    const toTheTop = async () => {
      await root.getByTestId('workspace-band-git').scrollIntoViewIfNeeded();
      await expect(root.getByTestId('workspace-band-git')).toBeInViewport();
    };
    await root.getByTestId('workspace-band-run-start').click();
    await runInView(root);

    await toTheTop();
    await root.getByRole('button', { name: 'Restart', exact: true }).click();
    await runInView(root);

    // The palette, with the tab already open: the server says that the app runs.
    await toTheTop();
    await page.route(`**${LIST}/ws-one/run`, (route) => route.fulfill({ status: 409, json: { sessionName: 'ws-run-1', alreadyRunning: true } }));
    await runFromPalette(page);
    await runInView(root);

    // The palette from another tab of the issue; the git state answers late and makes its card higher.
    await page.route(`**${LIST}/ws-one/git*`, async (route) => { await new Promise((done) => setTimeout(done, 1_000)); await route.fallback(); });
    await root.locator('[data-section="DrawerTabs"]').getByRole('tab', { name: 'Overview' }).click();
    await expect(root.getByTestId('workspace-view-run-terminal')).toHaveCount(0);
    await runFromPalette(page);
    await onFolder(page);
    await runInView(root);
    await page.waitForTimeout(1_500);
    await runInView(root);

    // Coming back to the tab without a run does not move the page.
    await root.locator('[data-section="DrawerTabs"]').getByRole('tab', { name: 'Overview' }).click();
    await folderTab(root).click();
    await expect(root.getByTestId('workspace-view-run-terminal')).toBeAttached();
    await expect(root.getByTestId('folder-timelapse')).toBeInViewport();
    await page.context().close();
  });
}

test('each way opens the tab, from another page and from the full page of the issue on Overview', async ({ browser }) => {
  const { page, sent } = await open(browser, pageOf('ABC-1', 'overview'));
  const overview = async () => {
    await main(page).locator('[data-section="DrawerTabs"]').getByRole('tab', { name: 'Overview' }).click(LOAD);
    await expect(main(page).getByTestId('drawer-tab-panel-overview')).toBeVisible();
    expect(addressOf(page)).toBe(pageOf('ABC-1', 'overview'));
  };
  const section = page.getByTestId('sidebar-workspaces');
  const viaButton = () => page.getByTestId('issue-open-folder').click(LOAD);
  const viaRow = () => section.getByRole('button', { name: 'Open the folder of ABC-1' }).click(LOAD);
  const viaPalette = () => runFromPalette(page);
  for (const way of [viaButton, viaRow, viaPalette]) {
    await overview();
    await way();
    await onFolder(page);
    // The row of the ticket is current while its full page is on screen (FR-8).
    await expect(section.getByTestId('sidebar-ticket-workspace-ws-one')).toHaveAttribute('aria-current', 'page');
  }
  expect(sent.filter((entry) => entry === `POST ${LIST}/ws-one/run`)).toHaveLength(1);
  await expect(main(page).getByTestId('workspace-view-run-terminal')).toBeVisible();

  await page.goto(`${dashboard.baseUrl}/workspaces`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('ticket-workspaces-row-ws-one')).toBeVisible(LOAD);
  await expect(section.getByTestId('sidebar-ticket-workspace-ws-one')).not.toHaveAttribute('aria-current', 'page');
  await page.getByTestId('ticket-workspaces-row-ws-one').getByRole('button', { name: 'Open the folder of ABC-1' }).click();
  await onFolder(page);
  await page.goBack();
  await expect.poll(() => addressOf(page)).toBe('/workspaces');
  await viaPalette();
  await onFolder(page);
  await page.context().close();
});

test('a press on the title or on the number opens the drawer, which has no tab Folder; its button and "Full page" open the tab', async ({ browser }) => {
  const { page } = await open(browser, '/workspaces');
  const line = page.getByTestId('sidebar-ticket-workspace-ws-one');
  for (const text of ['ABC-1', 'Remember the last open project']) {
    // The text itself, not the middle of the row.
    await line.getByText(text, { exact: true }).click(LOAD);
    await expect(drawer(page).getByTestId('drawer-tabs')).toBeVisible();
    expect(addressOf(page)).toMatch(/^\/workspaces\?issue=ABC-1/);
    await expect(folderTab(drawer(page))).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
  }
  await page.goto(`${dashboard.baseUrl}/workspaces?issue=ABC-1&tab=overview`, { waitUntil: 'domcontentloaded' });
  await drawer(page).getByTestId('issue-open-folder').click(LOAD);
  await onFolder(page);
  await page.goBack();
  await expect.poll(() => new URL(page.url()).pathname).toBe('/workspaces');

  await page.goto(`${dashboard.baseUrl}/workspaces?issue=ABC-1&tab=folder`, { waitUntil: 'domcontentloaded' });
  await expect(drawer(page).getByTestId('drawer-tab-panel-overview')).toBeVisible(LOAD);
  expect(addressOf(page)).toBe('/workspaces?issue=ABC-1&tab=folder');
  await drawer(page).getByTestId('drawer-full-page').click();
  await onFolder(page);
  await page.context().close();
});

test('the old address opens the tab, and Back does not return to it', async ({ browser }) => {
  const { page } = await open(browser, '/workspaces');
  await expect(page.getByTestId('ticket-workspaces-row-ws-one')).toBeVisible(LOAD);
  await page.goto(`${dashboard.baseUrl}/workspace/ws-one?view=tools`, { waitUntil: 'domcontentloaded' });
  await onFolder(page);
  await page.goBack();
  await expect.poll(() => addressOf(page)).toBe('/workspaces');
  await page.context().close();
});

test('an issue without an agent says so, and its message box is there', async ({ browser }) => {
  const { page } = await open(browser, pageOf('ABC-6', 'folder'));
  await expect(main(page).getByTestId('folder-no-agent')).toHaveText('No agent works on this issue, so there is no agent terminal.', LOAD);
  await expect(main(page).locator('[contenteditable="true"]')).toBeInViewport({ ratio: 1 });
  await fits(page, main(page));
  await shot(page, 'no-agent-page-1440-light.png');
  await page.context().close();
});

for (const width of [1440, 390]) {
  test(`an issue without a project has the tab in its drawer at ${width} px`, async ({ browser }) => {
    const { page } = await open(browser, '/workspace/ws-orphan?view=tools', { width });
    await expect(drawer(page).getByRole('heading', { name: 'Move the old invoices' })).toBeVisible(LOAD);
    await expect(folderTab(drawer(page))).toHaveAttribute('aria-selected', 'true');
    await expect(drawer(page).getByTestId('workspace-band-git-target')).toHaveText('3 commits behind main');
    await fits(page, drawer(page));
    await shot(page, `no-project-drawer-${width}-light.png`);
    await page.context().close();
  });
}

test('a folder without an issue keeps its page, with its notes, its terminal and its time lapse', async ({ browser }) => {
  const { page } = await open(browser, '/workspace/ws-notes');
  const view = page.getByTestId('workspace-view');
  await expect(view).toContainText('The last project is stored.', LOAD);
  expect(addressOf(page)).toBe('/workspace/ws-notes');
  await expect(view.getByTestId('workspace-band-git-target')).toHaveCount(0);
  await expect(view.getByTestId('workspace-band-git-pull')).toHaveText('Pull');
  await view.getByTestId('workspace-band-run-start').click();
  await expect(view.getByTestId('workspace-view-run-terminal').locator('.xterm')).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, 'scratch-page-1440-light.png');
  await view.getByTestId('workspace-view-timelapse').click();
  await expect(page.getByText('Timelapse · notes').first()).toBeAttached();
  await expect(view).toHaveCount(0);
  await page.context().close();
});

test('a list of folders that fails is said in the tab, and is not asked again without a pause', async ({ browser }) => {
  const { page, sent } = await open(browser, pageOf('ABC-1', 'folder'), { listFails: true });
  const reads = () => sent.filter((entry) => entry === `GET ${LIST}`).length;
  await expect(main(page).getByTestId('folder-list-failed')).toBeVisible(LOAD);
  await expect(folderTab(main(page))).toHaveAttribute('aria-selected', 'true');
  await shot(page, 'failed-list-page-1440-light.png');
  const before = reads();
  await page.waitForTimeout(12_000);
  // One poll each 10 seconds: one or two fall into this time. A loop made about 100 a second.
  expect(reads() - before).toBeGreaterThanOrEqual(1);
  expect(reads() - before).toBeLessThanOrEqual(2);
  const pressed = reads();
  await page.getByTestId('folder-list-failed-retry').click();
  await expect.poll(reads).toBe(pressed + 1);
  await page.context().close();
});
