/**
 * PAN-8034: one Home for everybody, in a real browser.
 *
 * A new browser and one that remembers Advanced both get the plain form. "Show agents and cost" adds two cells to the
 * rows and stays after a reload; each button of a row then sends its request once, and the title leads to the changes,
 * the terminal and the conversation. With many projects the button finds one by name.
 *
 * On an isolated dashboard with a seeded store and a browser context of its own; no request that starts, merges or
 * wakes something reaches the server. `npm run build` first. Pictures go to docs/screenshots/pan-8034/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WS_METHODS } from '@overdeck/contracts';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pageProblems } from './fixtures/page-sweep.js';
import { minutesAgo, seedSimplePage, snapshotEntry, type SeededIssue } from './fixtures/simple-issue.js';

test.describe.configure({ mode: 'parallel' });
test.setTimeout(120_000);

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8034');
const SOON = { timeout: 30_000 };

const pr = (number: number, reviewState = 'approved') => ({ url: `https://github.com/acme/demo/pull/${number}`, number, state: 'open', reviewState, checks: 'green', mergeable: true });
const agent = (id: number, extra: object = {}) => ({ id: `agent-pan-${id}`, runtime: 'claude-code', model: 'claude-opus-5-5', ...extra });
const asks = (question: string) => ({
  pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'],
  pendingAskUserQuestion: { toolUseId: `tu-${question.length}`, askedAt: minutesAgo(8), questions: [{ question, options: [{ label: 'By area' }, { label: 'By date' }] }] },
});

/** A question that Overdeck cannot quote. It opens no window over the page. */
const asksOnScreen = { hasPendingQuestion: true, pendingInputCount: 1, pendingInputKinds: ['paneQuestion'] };

/** One issue for each button of Home, and one that is done. */
const ISSUES = [
  { id: 'PAN-1', title: 'Remember the last open project', issue: { hasPlan: true }, derived: { state: 'planned' } },
  { id: 'PAN-2', title: 'Show the size of a download before it starts', issue: { createdAt: minutesAgo(30) }, derived: { state: 'backlog' } },
  { id: 'PAN-3', title: 'Sort the project list by name', issue: { state: 'in_review' }, derived: { state: 'ready', pr: pr(9) }, agents: [agent(3, { status: 'stopped' })] },
  { id: 'PAN-4', title: 'Group the release notes by area or list them by date', issue: { state: 'in_progress' }, derived: { state: 'working' }, agents: [agent(4, asks('Group the 14 fixes by area, or list them by date?'))] },
  { id: 'PAN-5', title: 'Keep pending requests when the dashboard restarts', issue: { state: 'in_progress' }, derived: { state: 'working' }, agents: [agent(5)] },
  { id: 'PAN-6', title: 'Archive from the command line fails with "Missing origin"', issue: { state: 'in_progress' }, derived: { state: 'working' }, agents: [agent(6, { status: 'stopped', paused: true, pausedReason: 'operator hold', pausedAt: minutesAgo(600) })] },
  { id: 'PAN-7', title: 'Retry the merge train after a red required check', issue: { state: 'in_review' }, derived: { state: 'changes-requested', pr: pr(10, 'changes-requested') }, agents: [agent(7, { status: 'stopped' })] },
  { id: 'PAN-8', title: 'Resume a stuck work agent from its last transcript', issue: { state: 'in_progress' }, derived: { state: 'working', attention: 'stuck' }, agents: [agent(8)] },
  { id: 'PAN-9', title: 'Move the public API docs into their own repository', issue: { state: 'done', status: 'Done' }, derived: { state: 'merged', pr: pr(11) }, agents: [agent(9, { status: 'stopped', lastActivity: minutesAgo(600) })] },
] as unknown as SeededIssue[];
const COSTS = { 1: 0.42, 3: 12.5, 4: 8.16, 5: 31.07, 6: 2.9, 7: 104.33, 8: 0.08, 9: 19.75 };

const PREREQUISITES = {
  platform: 'linux', allRequiredFound: true, checks: [], auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null }, memory: { availableGb: 31.2, warnGb: 4, low: false },
};

interface Project { key: string; name: string; prefix: string }
const PROJECT: Project = { key: 'overdeck', name: 'overdeck', prefix: 'PAN' };

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

interface Visit {
  issues?: readonly SeededIssue[];
  projects?: readonly Project[];
  width?: number;
  theme?: 'light' | 'dark';
  /** What an old dashboard left in the browser. */
  remembered?: 'simple' | 'advanced' | null;
  url?: string;
}

/** Opens Home, and gives every request that would change something: its path and what it says. */
async function open(page: Page, { issues = ISSUES, projects = [PROJECT], width = 1440, theme = 'light', remembered = null, url = '/' }: Visit = {}) {
  const sent: { url: string; body: unknown }[] = [];
  await seedSimplePage(page, issues);
  // With a stream that answers, every source of the number of "Needs you" has answered, so the page shows it without a "+".
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.onMessage((raw) => {
    for (const frame of [JSON.parse(raw.toString()) as Record<string, unknown>].flat()) {
      const answer = (value: unknown) => ws.send(JSON.stringify({ requestId: String(frame['id']), _tag: 'Exit', exit: { _tag: 'Success', value } }));
      if (frame['_tag'] === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
      if (frame['_tag'] !== 'Request') continue;
      if (frame['tag'] === WS_METHODS.getSnapshot) answer(snapshotEntry(issues).data);
      if (frame['tag'] === WS_METHODS.replayEvents) answer([]);
    }
  }));
  await page.addInitScript(({ mode, look }) => {
    // Only on the first load, as a browser that comes from an old dashboard.
    if (mode === null || sessionStorage.getItem('pan-8034')) localStorage.removeItem('overdeck:ui-mode');
    else localStorage.setItem('overdeck:ui-mode', mode);
    sessionStorage.setItem('pan-8034', '1');
    localStorage.setItem('overdeck.ui.theme', look);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, { mode: remembered, look: theme });
  const answers: readonly (readonly [string, unknown])[] = [
    ['**/api/registered-projects', projects.map(({ key, name, prefix }) => ({ key, name, path: `/home/dev/${key}`, githubRepo: `acme/${key}`, issuePrefixes: [prefix], linearTeam: prefix }))],
    ['**/api/prerequisites*', PREREQUISITES],
    ['**/api/metrics/summary', { today: { totalCost: 10.77, agentCount: 1, activeCount: 1, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } }],
    ['**/api/costs/by-issue*', { issues: Object.entries(COSTS).map(([id, totalCost]) => ({ issueId: `PAN-${id}`, totalCost, byModel: {}, byStage: {} })) }],
    ['**/api/conversations', []],
    ['**/api/conversations/pending-input', []],
    ['**/api/questions', { questions: [], endedIds: [] }],
    ['**/api/sync-status', { needed: false, banner: false }],
    ['**/api/settings/conversation-search/status', { enabled: false }],
    ['**/api/issues/resource-allocated*', []],
  ];
  for (const [address, json] of answers) await page.route(address, (route) => (route.request().method() === 'GET' ? route.fulfill({ json }) : route.fallback()));
  for (const address of ['**/api/agents', '**/api/agents/*/{tell,recover,unpause}', '**/api/issues/*/{merge,start-planning}']) {
    await page.route(address, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      const { pathname } = new URL(route.request().url());
      sent.push({ url: pathname, body: route.request().postDataJSON() });
      if (pathname.endsWith('/start-planning')) return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"started"}\n\ndata: {"type":"complete"}\n\n' });
      return route.fulfill({ json: { success: true } });
    });
  }
  // The question of PAN-4 also opens a window over the page; put aside, it stays in its row.
  await page.addLocatorHandler(questionWindow(page), () => page.keyboard.press('Escape'));
  await page.setViewportSize({ width, height: width < 700 ? 844 : 1000 });
  await page.goto(`${dashboard.baseUrl}${url}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible(SOON);
  return sent;
}

const questionWindow = (page: Page): Locator => page.locator('[data-component="modal-scrim"]').filter({ hasText: 'Group the 14 fixes' });
const home = (page: Page): Locator => page.locator('[data-component="home-page"]');
const columns = (page: Page, now: 'Show' | 'Hide'): Locator => home(page).getByRole('button', { name: `${now} agents and cost`, exact: true });
const drawer = (page: Page): Locator => page.getByTestId('issue-drawer');
const row = (page: Page, issue: number): Locator => home(page).locator('.list-row').filter({ hasText: ISSUES[issue - 1]!.title! });
const sections = ['home-needs', 'home-ready', 'home-working', 'home-finished'] as const;

async function plainForm(page: Page): Promise<void> {
  for (const id of sections) await expect(home(page).locator(`#${id}`)).toBeVisible();
  await expect(columns(page, 'Show')).toHaveAttribute('aria-pressed', 'false');
  await expect(home(page).getByTestId('home-row-agent')).toHaveCount(0);
  await expect(home(page).getByTestId('home-row-cost')).toHaveCount(0);
  await expect(home(page).getByText('today', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(Simple|Advanced)$/ })).toHaveCount(0);
}

for (const width of [1440, 390]) {
  for (const remembered of [null, 'advanced'] as const) {
    test(`${remembered ? 'a browser that remembers Advanced' : 'a new browser'} gets the plain form, at ${width} px`, async ({ page }) => {
      await open(page, { width, remembered });
      await plainForm(page);
      expect(await page.evaluate(() => localStorage.getItem('overdeck:ui-mode'))).toBeNull();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await plainForm(page);
    });
  }
}

test('the agents and the cost stay after a reload, and the keyboard takes them away', async ({ page }) => {
  await open(page);
  await columns(page, 'Show').click();
  await expect(row(page, 5).getByTestId('home-row-agent')).toHaveText('Agent work · claude-code · claude-opus-5-5');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(columns(page, 'Hide')).toHaveAttribute('aria-pressed', 'true', SOON);
  await expect(row(page, 5).getByTestId('home-row-cost')).toContainText('31.07');
  await expect(home(page).getByText('10.77')).toBeVisible();
  await columns(page, 'Hide').focus();
  await page.keyboard.press('Enter');
  await expect(columns(page, 'Show')).toBeFocused();
  await plainForm(page);
  await page.keyboard.press('Space');
  await expect(columns(page, 'Hide')).toHaveAttribute('aria-pressed', 'true');
});

const KRUX: Project = { key: 'krux', name: 'krux', prefix: 'KRX' };

for (const width of [1440, 1024, 768, 390]) {
  test(`a second click at the same place takes the agents and the cost away, at ${width} px`, async ({ page }) => {
    await open(page, { width, projects: [PROJECT, KRUX] });
    await expect(home(page).getByRole('button', { name: 'Project shown on Home' })).toBeVisible();
    const before = (await columns(page, 'Show').boundingBox())!;
    // Near the right edge, where a narrower button would miss it.
    const [x, y] = [before.x + before.width - 2, before.y + before.height / 2];
    await page.mouse.click(x, y);
    await expect(columns(page, 'Hide')).toBeVisible();
    await expect(home(page).getByText('10.77')).toBeVisible();
    expect(await columns(page, 'Hide').boundingBox()).toEqual(before);
    await page.mouse.click(x, y);
    await plainForm(page);
    expect(await columns(page, 'Show').boundingBox()).toEqual(before);
  });
}

test('the message box starts in the project that Home shows, until the person picks another one in it', async ({ page }) => {
  await open(page, { projects: [PROJECT, KRUX], url: '/?project=krux' });
  const box = home(page).getByTestId('home-composer-project-slot').getByRole('button').first();
  await expect(box).toHaveText('In krux');
  await expect(home(page).getByTestId('home-composer-hint')).toContainText('in krux');
  await box.click();
  await page.getByRole('menuitem', { name: /^overdeck/ }).click();
  await expect(box).toHaveText('In overdeck');
  await expect(home(page).getByRole('button', { name: 'Project shown on Home' })).toHaveText('krux');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(box).toHaveText('In krux', SOON);
  await home(page).getByRole('button', { name: 'Show all projects' }).click();
  await expect(box).toHaveText('In overdeck');
});

test('with the agents and the cost each button sends its request once', async ({ page }) => {
  const sent = await open(page);
  await columns(page, 'Show').click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(columns(page, 'Hide')).toBeVisible(SOON);
  const press = (issue: number, name: string) => row(page, issue).getByRole('button', { name, exact: true }).click();
  const next = async (url: string, body: unknown) => {
    await expect.poll(() => sent.length).toBeGreaterThan(0);
    // A second request of the same click would come at once.
    await page.waitForTimeout(300);
    expect(sent.splice(0)).toEqual([{ url, body }]);
  };

  await press(3, 'Merge to main');
  await page.getByRole('alertdialog', { name: 'Merge PAN-3 to main?' }).getByRole('button', { name: 'Merge to main' }).click();
  await next('/api/issues/PAN-3/merge', expect.anything());
  await press(1, 'Start work');
  await next('/api/agents', { issueId: 'PAN-1' });
  await press(2, 'Plan and start…');
  await page.getByRole('dialog', { name: 'Plan: PAN-2' }).getByRole('button', { name: 'Plan it, then build it by itself' }).click();
  await next('/api/issues/PAN-2/start-planning', expect.objectContaining({ auto: true, autoStart: true }));
  await press(6, 'Let agent continue');
  await next('/api/agents/agent-pan-6/unpause', {});
  await press(8, 'Recover agent');
  await next('/api/agents/agent-pan-8/recover', null);
  await press(7, 'Tell the agent to fix them');
  await next('/api/agents/agent-pan-7/tell', { message: 'Please address the review findings and get this back to green.' });
});

test('the title leads to the changes, the terminal and the conversation of the issue', async ({ page }) => {
  await open(page);
  await columns(page, 'Show').click();
  await row(page, 5).getByRole('link', { name: ISSUES[4]!.title }).click();
  await expect(drawer(page)).toHaveAccessibleName('Issue PAN-5');
  // The terminal is a view of the tab Conversation.
  for (const name of ['Changes', 'Conversation', 'Terminal']) {
    const tab = drawer(page).getByRole('tab', { name }).first();
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  }
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
  await expect(columns(page, 'Hide')).toBeVisible();
});

const MANY: Project[] = Array.from({ length: 200 }, (_, i) => ({ key: `project-${i}`, name: `Project ${i}`, prefix: `P${i}X` }));
MANY[150] = { ...MANY[150]!, name: 'Harbour lights' };
/** Seven, three and two questions. */
const WAITING = [...Array<number>(7).fill(3), ...Array<number>(3).fill(150), ...Array<number>(2).fill(199)].map((project, i) => ({
  id: `P${project}X-${i + 1}`, title: `Question number ${i + 1}`, issue: { state: 'in_progress' }, derived: { state: 'working' },
  agents: [{ ...agent(i), id: `agent-p${project}x-${i + 1}`, ...asksOnScreen }],
})) as unknown as SeededIssue[];

test('of 200 projects Home shows what waits, and the search shows one of them', async ({ page }) => {
  await open(page, { issues: WAITING, projects: MANY });
  const waiting = home(page).getByTestId('home-needs-you-row');
  await expect(waiting).toHaveCount(12);
  await expect(home(page).getByText(/^Project \d+$/)).toHaveCount(0);

  const choice = home(page).getByRole('button', { name: 'Project shown on Home' });
  await expect(choice).toHaveText('All projects');
  await choice.focus();
  await page.keyboard.press('Enter');
  const list = page.getByRole('dialog', { name: 'Choose a project' });
  await list.getByTestId('project-choice-filter').fill('harbour');
  await expect(list.locator('[data-testid^="project-choice-project-"]')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(list).toHaveCount(0);

  const chosen = async () => {
    await expect(choice).toHaveText('Harbour lights');
    await expect(waiting).toHaveCount(3);
    await expect(home(page).getByTestId('home-needs-outside')).toContainText('9 more wait outside Harbour lights.', SOON);
    expect(new URL(page.url()).searchParams.get('project')).toBe('project-150');
  };
  await chosen();
  await waiting.first().getByRole('link', { name: /^Question number/ }).click();
  await expect(drawer(page)).toBeVisible();
  await page.goBack();
  await expect(drawer(page)).toHaveCount(0);
  await chosen();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(choice).toHaveText('Harbour lights', SOON);
  await chosen();
  await home(page).getByRole('button', { name: 'Show all projects' }).click();
  await expect(waiting).toHaveCount(12);
});

/** The cells of all sections, measured in one frame. */
const cells = (page: Page) => home(page).evaluate((root) => {
  const boxes = (testId: string) => [...root.querySelectorAll(`[data-testid="${testId}"]`)].map((cell) => cell.getBoundingClientRect());
  return {
    page: root.clientWidth,
    titles: boxes('home-row-title').map(({ width }) => Math.round(width)),
    agents: boxes('home-row-agent').map(({ left }) => Math.round(left)),
    costs: boxes('home-row-cost').map(({ right }) => Math.round(right)),
  };
});

for (const width of [390, 760, 1024, 1440]) {
  test(`at ${width} px nothing scrolls sideways, a title keeps its room and the cells stand in line`, async ({ page }) => {
    await open(page, { width });
    for (const shown of [false, true]) {
      if (shown) await columns(page, 'Show').click();
      await expect(home(page).getByTestId('home-row-agent')).toHaveCount(shown ? ISSUES.length : 0);
      await expect.poll(() => page.evaluate(pageProblems)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const { page: room, titles, agents, costs } = await cells(page);
      expect(titles).toHaveLength(ISSUES.length);
      expect(Math.min(...titles)).toBeGreaterThanOrEqual(150);
      if (!shown) continue;
      // Below 760 px of page the two stand under the title.
      expect(room >= 760).toBe(width >= 760);
      if (room >= 760) {
        expect(new Set(agents).size, `agents start at ${agents.join(', ')}`).toBe(1);
        expect(new Set(costs).size, `costs end at ${costs.join(', ')}`).toBe(1);
      }
    }
  });
}

for (const width of [1440, 390]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`pictures at ${width} px, ${theme}`, async ({ page }) => {
      const other = { id: 'KRX-1', title: 'Draw the map in the colors of the theme', issue: { state: 'in_progress' }, derived: { state: 'working' }, agents: [{ ...agent(1), id: 'agent-krx-1', ...asksOnScreen }] } as unknown as SeededIssue;
      await open(page, { width, theme, issues: [...ISSUES, other], projects: [PROJECT, KRUX] });
      // Names a source that has not answered.
      await expect.poll(() => home(page).getByTestId('needs-you-gap').allInnerTexts(), SOON).toEqual([]);
      await expect(home(page).getByTestId('home-status-needs-you')).toHaveText('2need you');
      const picture = async (name: string) => {
        await expect.poll(() => page.evaluate(pageProblems)).toEqual([]);
        // The whole of Home, which scrolls inside the window.
        const height = await home(page).evaluate((root) => root.scrollHeight + window.innerHeight - root.clientHeight);
        await page.setViewportSize({ width, height });
        await page.mouse.move(0, 0);
        await expect(questionWindow(page)).toHaveCount(0);
        await page.screenshot({ path: path.join(PICTURES, `${name}-${width}-${theme}.png`), animations: 'disabled' });
      };
      await picture('plain');
      await columns(page, 'Show').click();
      await expect(row(page, 5).getByTestId('home-row-cost')).toContainText('31.07');
      await picture('columns');
      await home(page).getByRole('button', { name: 'Project shown on Home' }).click();
      await page.getByTestId('project-choice-overdeck').click();
      await expect(home(page).getByTestId('home-needs-outside')).toContainText('1 more waits outside overdeck.');
      await picture('project');
    });
  }
}
