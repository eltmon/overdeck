/**
 * PAN-8083: in a narrow window the whole issue scrolls. The row of tabs stays at the top of the drawer or the page, the
 * message box at its bottom, and between them a person reads every tab to its last line, under an open question with four
 * explained answers, a title of 120 characters and two repositories. At 1440 px the body of the tab scrolls as before.
 *
 * `toBeInViewport` is also true for text under the row or the message box, so the boxes are compared and the hit test
 * asks what is really on top.
 *
 * On an isolated dashboard with the seed of PAN-8027, in the browser context of the test. Every write is answered here.
 * `npm run build` first. With PAN_8083_WRITE=1 the pictures go to docs/screenshots/pan-8083/.
 *
 * PAN-8234 adds what needs the same seed: the ✕ at the end of the row of tabs, the room of the transcript beside a
 * question, and "Question" in the row. With PAN_8234_WRITE=1 its pictures go to docs/screenshots/pan-8234/.
 */
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedIssuePlaces, usageHome } from './fixtures/issue-places.js';
import { minutesAgo, type SeededIssue } from './fixtures/simple-issue.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PICTURES = path.join(REPO_ROOT, 'docs/screenshots/pan-8083');
const PICTURES_8234 = path.join(REPO_ROOT, 'docs/screenshots/pan-8234');
/** The work agent and four that have ended, which make the list of sessions as high as it gets. */
const AGENT_IDS = ['agent-pan-101', 'planning-pan-101', 'agent-pan-101-review', 'agent-pan-101-test', 'strike-pan-101'];
/** 120 characters. */
const TITLE = 'Remember the last open project of every window, also after a restart of the computer and after a new name of the project';
const PR = { url: 'https://github.com/acme/overdeck/pull/901', number: 901, state: 'open', reviewState: 'none', checks: 'green', mergeable: true };
const SOURCE = readFileSync(path.join(REPO_ROOT, 'packages/xbrief/test/overdeck.xbrief.json'), 'utf8');
const PLAN = { source: SOURCE, statuses: { read: 'completed', check: 'in_progress' }, criticalPath: ['check'] };
const DIFF_FILE = 'src/lib/projects/last-open.ts';
const DIFF = [
  `diff --git a/${DIFF_FILE} b/${DIFF_FILE}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${DIFF_FILE}`, '@@ -0,0 +1,90 @@',
  ...Array.from({ length: 90 }, (_, index) => `+export const line${index + 1} = ${index + 1};`),
].join('\n');
const LAST_MESSAGE = 'This is the last message of the session.';
const SCREEN = '> Run the tests of the project list\r\n\r\n  12 passed (12)\r\n\r\n> ';

const question = () => ({
  toolUseId: 'tu-1', askedAt: minutesAgo(3),
  questions: [{
    question: 'Which project should open first?',
    context: 'Both are open now.',
    options: ['The last one', 'The first in the list', 'The newest', 'Ask every time'].map((label) => ({ label, description: 'It also says what happens to the projects that are open now, and what a restart changes for each of them.' })),
  }],
});
const issueWith = (asking: boolean, agents = 1): SeededIssue => ({
  id: 'PAN-101', title: TITLE, issue: { state: 'in_progress', status: 'In Progress', hasPlan: true },
  agents: [
    { id: 'agent-pan-101', lastActivity: minutesAgo(4), ...(asking ? { hasPendingQuestion: true, pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: question() } : {}) },
    ...AGENT_IDS.slice(1, agents).map((id) => ({ id, status: 'stopped' as const, lastActivity: minutesAgo(50) })),
  ],
  derived: { state: 'working', agentLive: true, ...(asking ? { attention: 'needs-you' } : {}), pr: PR, branch: { name: 'feature/pan-101', pushed: true, aheadOfMain: 2 } } as SeededIssue['derived'],
});

const member = (key: string, isHome: boolean) => ({
  key, isHome, defaultBranch: 'main', targetBranch: 'main', state: 'ready', baseSha: 'b', head: 'h', prUrl: null, adopted: false, branch: 'feature/pan-101',
  path: `/w/${key}`, repo: `/w/${key}`, blockers: [], comparison: { base: 'b', head: 'h', files: 1, additions: 90, deletions: 0 },
});
const SKILLS = {
  project: 'overdeck', issue: 'PAN-101', packs: [],
  skills: Array.from({ length: 40 }, (_, index) => ({
    name: `skill-${String(index + 1).padStart(2, '0')}`, description: 'What the skill does for an agent.', core: false, global: null, project: null, issue: null, enabled: true, effective: 'on', source: 'default',
  })),
};

type Size = 'drawer' | 'page';
type Width = 390 | 1440;

let dashboard: IsolatedDashboard;
let usage: ReturnType<typeof usageHome>;
test.setTimeout(150_000);
// One dashboard for each worker; the tests share nothing.
test.describe.configure({ mode: 'parallel' });
test.beforeAll(async () => {
  usage = usageHome();
  dashboard = await startIsolatedDashboard({ env: usage.env });
});
test.afterAll(async () => {
  await dashboard?.stop();
  if (usage) rmSync(usage.scratch, { recursive: true, force: true });
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

interface OpenOptions { width?: Width; height?: number; asking?: boolean; agents?: number; tab?: string; theme?: 'light' | 'dark' }

/** Opens the issue on a tab. `answers` has each answer to the question; no write reaches the server. */
async function open(page: Page, size: Size, { width = 390, height, asking = true, agents = 1, tab = 'overview', theme = 'light' }: OpenOptions = {}): Promise<{ answers: unknown[] }> {
  await seedIssuePlaces(page, { theme, issues: [issueWith(asking, agents)] });
  await page.route(/\/api\/(agents|issues|workspaces)\b/, (route) => (route.request().method() === 'GET' ? route.fallback() : route.fulfill({ json: { success: true } })));
  const answers: unknown[] = [];
  await page.route('**/api/agents/*/answer-question', (route) => {
    answers.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true, deliveryOk: true } });
  });
  const messages = [
    ...Array.from({ length: 20 }, (_, index) => ({ id: `m${index}`, role: 'assistant', text: `Step ${index + 1} is done.\n\nThe list opens again.`, createdAt: minutesAgo(30 - index), completedAt: minutesAgo(30 - index) })),
    { id: 'last', role: 'assistant', text: LAST_MESSAGE, createdAt: minutesAgo(4), completedAt: minutesAgo(4) },
  ];
  const pr = { number: 901, title: TITLE, url: PR.url, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'feature/pan-101', author: null, createdAt: minutesAgo(90), updatedAt: minutesAgo(5), reviewDecision: null, reviewRequests: [], statusCheckRollup: [], additions: 90, deletions: 0, files: [{ path: DIFF_FILE, additions: 90, deletions: 0 }] };
  const gets: Array<[string | RegExp, () => unknown]> = [
    ['**/api/issues/PAN-101/pr', () => ({ issueId: 'PAN-101', pr })],
    ['**/api/issues/PAN-101/pr/details', () => ({ issueId: 'PAN-101', diff: DIFF })],
    ['**/api/diffs/compare?*', () => ({ files: [{ path: DIFF_FILE, additions: 90, deletions: 0 }], diff: DIFF })],
    [/\/api\/issues\/PAN-101\/members$/, () => ({ issueId: 'PAN-101', home: 'overdeck', landedCount: 0, requiredCount: 2, blockers: [], members: [member('overdeck', true), member('web', false)] })],
    [/\/api\/workspaces\/PAN-101\/plan(\?.*)?$/, () => PLAN],
    ['**/api/skills/overrides*', () => SKILLS],
    [/\/api\/workspace-registry\/ws-pan-101$/, () => ({
      id: 'ws-pan-101', projectId: 'overdeck', kind: 'issue', name: 'feature-pan-101', path: '/home/dev/overdeck/workspaces/feature-pan-101', issueId: 'PAN-101', layoutConfig: null, title: TITLE, isFavorite: false,
      isGitRepository: true, runCommand: null, runCommandDefault: null, runCommandOptions: [], openInEditorConfigured: true,
    })],
    ['**/api/workspace-registry/ws-pan-101/git*', () => ({ git: {
      branch: 'feature/pan-101', detached: false, dirtyFiles: 0, ahead: 0, behind: 0, hasUpstream: true, upstreamRef: 'origin/feature/pan-101', recentRemoteCommits: [], fetchedAt: Date.now() - 120_000,
      fetchFailed: false, target: { branch: 'main', behind: 3 },
    } })],
    ['**/api/workspace-registry/ws-pan-101/memory*', () => ({
      headline: 'The last project is stored.', status: null,
      observations: ['Wrote a test that shows the problem', 'Stored the last project', 'Checked it after a restart'].map((summary, index) => ({ id: `o${index}`, timestamp: minutesAgo(30 - index * 9), summary, actionStatus: null })),
    })],
    ['**/api/command-deck/activity/PAN-101*', () => ({ sections: AGENT_IDS.slice(0, agents).map((sessionId, index) => ({ type: 'work', sessionId, model: 'claude-opus-5-6', status: index === 0 ? 'running' : 'stopped', startedAt: minutesAgo(40 + index) })) })],
    ['**/api/issues/PAN-101/activity*', () => ({ issueId: 'PAN-101', title: null, trail: [], items: Array.from({ length: 20 }, (_, index) => ({ id: `e${index}`, at: minutesAgo(9 + index), kind: 'activity', stage: null, text: `Change number ${20 - index} of the list`, details: null, level: 'info', source: 'work', link: null })) })],
    ['**/api/agents/agent-pan-101/conversation*', () => ({ messages, workLog: [], streaming: false })],
    ['**/api/agents/*/has-session*', () => ({ lifecycle: { canResumeSession: true } })],
    ['**/api/metrics/summary', () => ({ today: { totalCost: 0, agentCount: 1, activeCount: 1, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } })],
  ];
  for (const [url, json] of gets) await page.route(url, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: json() }) : route.fallback()));
  await page.routeWebSocket(/\/ws\/terminal/, (ws) => ws.send(`\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: SCREEN })}`));
  await page.setViewportSize({ width, height: height ?? (width === 390 ? 844 : 1000) });
  const address = size === 'drawer' ? `/work/board?issue=PAN-101&tab=${tab}` : `/command-deck/overdeck/PAN-101?tab=${tab}`;
  await page.goto(`${dashboard.baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
  await expect(issue(page, size).getByTestId('drawer-tabs')).toBeVisible({ timeout: 30_000 });
  if (asking) await expect(card(page, size).getByRole('button', { name: /Ask every time/ })).toBeAttached({ timeout: 30_000 });
  // The drawer slides and scales in.
  await page.waitForTimeout(300);
  return { answers };
}

const issue = (page: Page, size: Size): Locator => (size === 'drawer' ? page.getByTestId('issue-drawer') : page.locator('main'));
/** What scrolls when the window is narrow: the drawer, or the box of the full page. */
const shell = (page: Page, size: Size): Locator => (size === 'drawer' ? page.getByTestId('issue-drawer') : page.locator('main [data-component="issue-detail"]').locator('xpath=..'));
const card = (page: Page, size: Size) => issue(page, size).getByTestId('question-card-subject');
const row = (page: Page, size: Size) => issue(page, size).locator('[data-section="DrawerTabs"]');
const body = (page: Page, size: Size) => issue(page, size).locator('[data-section="Detail Tabs"] + div');
const dockBox = (page: Page, size: Size) => issue(page, size).locator('[data-message-dock] [contenteditable="true"]');
const scrollTop = (page: Page, size: Size) => shell(page, size).evaluate((element) => element.scrollTop);
const toTop = (page: Page, size: Size) => shell(page, size).evaluate((element) => { element.scrollTop = 0; });

/** The wheel over the row of tabs, which is always on the screen, until the issue is at its end. */
async function wheelToEnd(page: Page, size: Size): Promise<void> {
  await row(page, size).hover({ position: { x: 4, y: 4 } });
  await expect.poll(async () => {
    await page.mouse.wheel(0, 2_000);
    return shell(page, size).evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  }, { timeout: 15_000 }).toBeLessThanOrEqual(1);
}

/** Every box inside the tab that has a limit of its own goes to its end. */
async function innerBoxesToEnd(page: Page, size: Size): Promise<void> {
  await body(page, size).evaluate((root) => {
    const visit = (node: Element | ShadowRoot): void => {
      for (const element of node.querySelectorAll('*')) {
        if (element.scrollHeight > element.clientHeight + 1 && ['auto', 'scroll'].includes(getComputedStyle(element).overflowY)) element.scrollTop = element.scrollHeight;
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    visit(root);
  });
}

/**
 * Where the lowest line of text of the tab stands: what is wrong with it, or nothing. It has to be below the row of tabs,
 * above the message box, and on top at its middle.
 */
async function lastLine(page: Page, size: Size): Promise<{ text: string; problems: string[] }> {
  return body(page, size).evaluate((root) => {
    const detail = root.parentElement!;
    const rowBottom = detail.querySelector('[data-section="DrawerTabs"]')!.getBoundingClientRect().bottom;
    const dock = detail.querySelector('[data-message-dock]');
    let last: { text: string; parent: Element; left: number; right: number; top: number; bottom: number } | null = null;
    const visit = (node: Node): void => {
      if (node instanceof Element && node.shadowRoot) visit(node.shadowRoot);
      for (const child of node.childNodes) {
        if (child instanceof Element) { if (!['STYLE', 'SCRIPT', 'TEXTAREA', 'SELECT'].includes(child.tagName)) visit(child); continue; }
        const parent = child.parentElement;
        if (child.nodeType !== Node.TEXT_NODE || !child.textContent!.trim() || !parent || !parent.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(child);
        for (const rect of range.getClientRects()) {
          if (rect.width < 3 || rect.height < 6) continue;
          if (!last || rect.bottom > last.bottom) last = { text: child.textContent!.trim(), parent, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        }
      }
    };
    visit(root);
    if (!last) return { text: '', problems: ['the tab has no text'] };
    const found = last as NonNullable<typeof last>;
    const problems: string[] = [];
    if (found.top < rowBottom - 0.5) problems.push(`under the row of tabs: ${found.top} < ${rowBottom}`);
    const floor = dock ? dock.getBoundingClientRect().top : window.innerHeight;
    if (found.bottom > floor + 0.5) problems.push(`under the message box or the window: ${found.bottom} > ${floor}`);
    let hit = document.elementFromPoint((found.left + Math.min(found.right, window.innerWidth)) / 2, (found.top + found.bottom) / 2);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint((found.left + Math.min(found.right, window.innerWidth)) / 2, (found.top + found.bottom) / 2);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (!hit || !(hit === found.parent || found.parent.contains(hit) || hit.contains(found.parent))) problems.push(`covered by ${hit?.outerHTML.slice(0, 120)}`);
    return { text: found.text, problems };
  });
}

/** The part is whole between the row of tabs and the message box, and it is what a press there reaches. */
async function uncovered(page: Page, size: Size, part: Locator, name: string): Promise<void> {
  await expect.poll(() => part.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const detail = element.closest('[data-component="issue-detail"]')!;
    const rowBottom = detail.querySelector('[data-section="DrawerTabs"]')!.getBoundingClientRect().bottom;
    const floor = detail.querySelector('[data-message-dock]')?.getBoundingClientRect().top ?? window.innerHeight;
    const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
    const problems: string[] = [];
    // Above the row of tabs is free too: there the part has not reached the row yet.
    if (box.bottom > floor + 0.5) problems.push(`under the message box: ${box.bottom} > ${floor}`);
    if (box.top < 0 || box.bottom > window.innerHeight) problems.push(`outside the window: ${box.top} to ${box.bottom}, row ends at ${rowBottom}`);
    if (!hit || !(hit === element || element.contains(hit))) problems.push(`covered by ${hit?.outerHTML.slice(0, 120)}`);
    return problems;
  }), { message: name }).toEqual([]);
}

/** A person can type in the message box without a scroll. The text is removed again. */
async function typesInDock(page: Page, size: Size, name: string): Promise<void> {
  const box = dockBox(page, size);
  await expect(box, name).toBeInViewport({ ratio: 1 });
  const before = await scrollTop(page, size);
  await box.click();
  await page.keyboard.type('One moment');
  await expect(box, name).toHaveText('One moment');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  await expect(box, name).toHaveText('');
  expect(await scrollTop(page, size), `${name}: typing does not move the issue`).toBe(before);
}

/** By test id: the name of the Tasks tab also has its count. */
const tabOf = (page: Page, size: Size, label: string) => issue(page, size).getByTestId(`drawer-tab-${label === 'Conversation' ? 'session' : label.toLowerCase()}`);

async function pick(page: Page, size: Size, label: string): Promise<void> {
  const tab = tabOf(page, size, label);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

/** A press by the element itself: Playwright's click scrolls the element into view first, and that would move the issue. */
const press = (part: Locator) => part.evaluate((element: HTMLElement) => element.click());

const twoFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));

/** From the end of Overview to Plan, whose answer waits: until then the tab is too short for its start to reach the row. */
async function pressPlanBeforeItLoads(page: Page, size: Size): Promise<() => void> {
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route(/\/api\/workspaces\/PAN-101\/plan(\?.*)?$/, async (route) => { await held; await route.fallback(); });
  await wheelToEnd(page, size);
  await press(tabOf(page, size, 'Plan'));
  await twoFrames(page);
  return answer;
}

async function startsUnderRow(page: Page, size: Size, name: string): Promise<void> {
  await expect.poll(async () => {
    const [tabs, content] = [(await row(page, size).boundingBox())!, (await body(page, size).boundingBox())!];
    return Math.abs(Math.round(content.y - tabs.y - tabs.height));
  }, { message: `${name}: the tab starts below the row of tabs` }).toBeLessThanOrEqual(1);
}

const TABS = ['Overview', 'Conversation', 'Tasks', 'Plan', 'Changes', 'Repositories', 'Activity', 'Discussion', 'Skills'];
const tabsOf = (size: Size) => (size === 'page' ? [...TABS, 'Folder'] : TABS);
/** These two have an input of their own, in the body, and no message box below. */
const OWN_INPUT = ['Conversation', 'Folder'];

/** Waits for what a tab shows, and opens what a person opens to see all of it. */
async function loaded(page: Page, size: Size, tab: string): Promise<void> {
  const part = body(page, size);
  const load = { timeout: 30_000 };
  switch (tab) {
    case 'Overview': await expect(part.getByTestId('drawer-tab-panel-overview')).toBeVisible(load); break;
    case 'Conversation': await expect(part.getByText(LAST_MESSAGE)).toBeAttached(load); break;
    case 'Plan': await expect(part.getByRole('region', { name: 'PAN-101 plan' }).locator('[data-node-id]')).toHaveCount(2, load); break;
    case 'Changes': {
      const column = part.getByTestId('member-column-web');
      const show = column.getByRole('button', { name: 'Show diff' });
      await show.click(load);
      await column.getByRole('button', { name: new RegExp(DIFF_FILE.replace(/[.]/g, '\\.')) }).click();
      await expect(column.getByText('line90')).toBeAttached(load);
      break;
    }
    case 'Repositories': await expect(part.getByTestId('ticket-merge-attention').first().or(part.getByText('web').first())).toBeAttached(load); break;
    case 'Activity': await expect(part.getByText('Change number 1 of the list')).toBeAttached(load); break;
    case 'Skills': await expect(part.getByText('skill-40')).toBeAttached(load); break;
    case 'Folder': await expect(part.getByText('Checked it after a restart')).toBeAttached(load); break;
    default: await expect(part).not.toBeEmpty(load);
  }
  // A tab whose reads have not answered yet grows afterwards.
  await page.waitForTimeout(500);
}

/** The end of a tab: its last line, or for the plan map and the transcript the end of their own box. */
async function readToEnd(page: Page, size: Size, tab: string): Promise<void> {
  await innerBoxesToEnd(page, size);
  await wheelToEnd(page, size);
  await innerBoxesToEnd(page, size);
  if (tab === 'Plan') await uncoveredEdge(page, size, body(page, size).getByRole('region', { name: 'PAN-101 plan' }));
  else if (tab === 'Conversation') await uncovered(page, size, body(page, size).getByText(LAST_MESSAGE), `${tab}: the last message`);
  else await expect.poll(async () => (await lastLine(page, size)).problems, { message: `${tab}: the last line` }).toEqual([]);
}

/** The lower edge of a box that is higher than the room shows between the row of tabs and the message box. */
async function uncoveredEdge(page: Page, size: Size, part: Locator): Promise<void> {
  const [box, tabs] = [(await part.boundingBox())!, (await row(page, size).boundingBox())!];
  const dock = await issue(page, size).locator('[data-message-dock]').boundingBox();
  expect(box.y + box.height, 'the lower edge is above the message box').toBeLessThanOrEqual((dock?.y ?? 844) + 0.5);
  expect(box.y + box.height, 'the lower edge is below the row of tabs').toBeGreaterThan(tabs.y + tabs.height);
  expect(await part.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const root = element.getRootNode() as Document | ShadowRoot;
    const hit = root.elementFromPoint((rect.left + rect.right) / 2, rect.bottom - 3);
    return hit !== null && element.contains(hit);
  }), 'nothing covers the lower edge').toBe(true);
}

/**
 * At the end of the scroll the row of tabs is at the top edge. Under a tab too short to carry it that far, it is where
 * the content below it ends at the bottom of the shell.
 */
async function rowAtTop(page: Page, size: Size, name: string): Promise<void> {
  await expect.poll(async () => {
    const [frame, tabs, content] = [(await shell(page, size).boundingBox())!, (await row(page, size).boundingBox())!, (await body(page, size).boundingBox())!];
    const dock = (await issue(page, size).locator('[data-message-dock]').boundingBox())?.height ?? 0;
    const expected = Math.max(0, frame.height - (tabs.height + content.height + dock));
    return Math.abs(Math.round(tabs.y - frame.y - expected));
  }, { message: `${name}: the row of tabs is at the top edge` }).toBeLessThanOrEqual(1);
}

/** Nothing scrolls sideways. A terminal and a wide table have their own scroller. */
async function fits(page: Page, size: Size, name: string): Promise<void> {
  expect(await shell(page, size).evaluate((element) => [document.documentElement, element].filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.tagName)), name).toEqual([]);
}

async function picture(page: Page, name: string, folder = PICTURES, write = 'PAN_8083_WRITE'): Promise<void> {
  if (process.env[write] !== '1') return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(folder, `${name}.png`), animations: 'disabled' });
}

for (const size of ['drawer', 'page'] as const) {
  test(`the wheel over any part moves the whole issue, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size);
    const parts: Array<[string, Locator, { x: number; y: number }?]> = [
      ['the title', issue(page, size).locator('[data-section="Header bar"]')],
      ['the sentence', issue(page, size).getByTestId('status-narrative')],
      ['the question', card(page, size).getByRole('button', { name: /The last one/ })],
      ['the row of tabs', row(page, size), { x: 4, y: 4 }],
      ['the message box', dockBox(page, size)],
    ];
    for (const [name, part, position] of parts) {
      await toTop(page, size);
      // Scrolls the part into view if it has to, and notes where the issue stands then.
      await part.hover(position ? { position } : undefined);
      const before = await scrollTop(page, size);
      await page.mouse.wheel(0, 200);
      await expect.poll(() => scrollTop(page, size), { message: name }).toBeGreaterThan(before);
    }
    // The body of the tab, when it is under the pointer.
    await toTop(page, size);
    await row(page, size).evaluate((element) => element.scrollIntoView({ block: 'start' }));
    const tabs = (await row(page, size).boundingBox())!;
    const before = await scrollTop(page, size);
    await page.mouse.move(195, tabs.y + tabs.height + 40);
    await page.mouse.wheel(0, 200);
    await expect.poll(() => scrollTop(page, size), { message: 'the body of the tab' }).toBeGreaterThan(before);
    await wheelToEnd(page, size);
    await rowAtTop(page, size, 'at the end');
    // The content has passed under the row: the body starts above its lower edge.
    const [rowBox, bodyBox] = [(await row(page, size).boundingBox())!, (await body(page, size).boundingBox())!];
    expect(bodyBox.y).toBeLessThan(rowBox.y + rowBox.height);
    // The focus on a tab of the stuck row moves nothing, and what is scrolled into view lands below the row.
    const end = await scrollTop(page, size);
    await row(page, size).getByRole('tab', { name: 'Overview' }).focus();
    expect(await scrollTop(page, size), 'the focus on a tab').toBe(end);
    // A real click in the message box, and typing there, move nothing either.
    const input = (await dockBox(page, size).boundingBox())!;
    await page.mouse.click(input.x + 20, input.y + input.height / 2);
    await page.keyboard.type('One');
    expect(await scrollTop(page, size), 'typing in the message box').toBe(end);
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');
    const panel = body(page, size).getByTestId('drawer-tab-panel-overview');
    await panel.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    const [stuck, shown] = [(await row(page, size).boundingBox())!, (await panel.boundingBox())!];
    expect(shown.y, 'the start of the tab is not under the row').toBeGreaterThanOrEqual(stuck.y + stuck.height - 0.5);
    await fits(page, size, size);
  });

  test(`the question, each tab and the message box, ${size}, at 390 px`, async ({ page }) => {
    const { answers } = await open(page, size);
    expect(await shell(page, size).evaluate((element) => element.scrollTop), 'opening the issue scrolls nothing').toBe(0);
    for (const tab of tabsOf(size)) {
      await toTop(page, size);
      await pick(page, size, tab);
      await loaded(page, size, tab);
      await toTop(page, size);
      if (OWN_INPUT.includes(tab)) await expect(dockBox(page, size), tab).toHaveCount(0);
      else await typesInDock(page, size, tab);
      await readToEnd(page, size, tab);
      await rowAtTop(page, size, tab);
      await fits(page, size, tab);
      if (tab === 'Conversation') {
        const own = body(page, size).locator('[contenteditable="true"]');
        await own.scrollIntoViewIfNeeded();
        await uncovered(page, size, own, 'the input of the conversation');
        const before = await scrollTop(page, size);
        await own.click();
        await page.keyboard.type('One moment');
        await expect(own).toHaveText('One moment');
        expect(await scrollTop(page, size), 'typing in the conversation does not move the issue').toBe(before);
        await page.keyboard.press('Control+a');
        await page.keyboard.press('Backspace');
      }
      if (tab === 'Folder') {
        const terminal = body(page, size).getByTestId('folder-agent-terminal').locator('.xterm');
        await terminal.scrollIntoViewIfNeeded();
        await expect(terminal).toBeInViewport({ ratio: 0.9 });
      }
    }

    // The question last, because the card goes with the answer.
    await toTop(page, size);
    await pick(page, size, 'Overview');
    const slot = issue(page, size).locator('[data-section="NeedsYouSlot"]');
    expect(await slot.evaluate((element) => [element, ...element.querySelectorAll('*')]
      .filter((node) => ['auto', 'scroll'].includes(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1)
      .map((node) => node.className)), 'the card has no scroller of its own').toEqual([]);
    expect(await slot.locator('> div').evaluate((element) => getComputedStyle(element).overflowY)).toBe('visible');
    const option = card(page, size).getByRole('button', { name: /Ask every time/ });
    await option.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await uncovered(page, size, option, 'the last answer');
    await option.click();
    const own = card(page, size).getByRole('textbox', { name: 'Your answer' });
    await own.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await uncovered(page, size, own, 'the answer box');
    const send = card(page, size).getByRole('button', { name: 'Send', exact: true });
    await uncovered(page, size, send, 'Send');
    await send.click();
    await expect.poll(() => answers.length).toBe(1);
    await expect(card(page, size)).toHaveCount(0);
    expect(answers).toHaveLength(1);
  });

  test(`a press that opens a tab shows its start, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size);
    await loaded(page, size, 'Overview');
    expect(await scrollTop(page, size), 'loading the issue scrolls nothing').toBe(0);
    await wheelToEnd(page, size);
    await press(tabOf(page, size, 'Plan'));
    await startsUnderRow(page, size, 'Plan, from the end of Overview');

    await press(tabOf(page, size, 'Repositories'));
    await loaded(page, size, 'Repositories');
    await wheelToEnd(page, size);
    await press(body(page, size).getByTestId('ticket-gather-prs'));
    await expect(body(page, size).locator('[data-section="Gather panel"]')).toBeVisible();
    await startsUnderRow(page, size, 'the gather panel');

    // At the top the question leaves less than 200 px for the tab, and the step "Work" is up there.
    await press(tabOf(page, size, 'Overview'));
    await toTop(page, size);
    await press(issue(page, size).locator('[data-testid="drawer-pipeline-strip"] button[data-phase="work"]'));
    await expect(tabOf(page, size, 'Conversation')).toHaveAttribute('aria-selected', 'true');
    await startsUnderRow(page, size, 'Conversation, from the step Work');
  });

  test(`a press shows the start of a tab that loads late, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size);
    await loaded(page, size, 'Overview');
    const answer = await pressPlanBeforeItLoads(page, size);
    answer();
    await loaded(page, size, 'Plan');
    await expect.poll(async () => Math.abs(Math.round((await row(page, size).boundingBox())!.y - (await shell(page, size).boundingBox())!.y)), { message: 'the row of tabs stands at the top' }).toBeLessThanOrEqual(1);
    await startsUnderRow(page, size, 'Plan, once it is there');
  });

  test(`a tab that loads late leaves the page to a person who moved, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size);
    await loaded(page, size, 'Overview');
    const answer = await pressPlanBeforeItLoads(page, size);
    await shell(page, size).dispatchEvent('pointerdown');
    const before = await scrollTop(page, size);
    answer();
    await loaded(page, size, 'Plan');
    await twoFrames(page);
    expect(await scrollTop(page, size)).toBe(before);
  });

  test(`a press leaves the issue where it is when the tab shows enough, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size, { asking: false });
    await loaded(page, size, 'Overview');
    const tabs = (await row(page, size).boundingBox())!;
    expect(844 - tabs.y - tabs.height, 'more than 200 px of the tab show').toBeGreaterThan(300);
    await press(tabOf(page, size, 'Activity'));
    await loaded(page, size, 'Activity');
    expect(await scrollTop(page, size)).toBe(0);
  });

  test(`without a question the message box takes text on every tab, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size, { asking: false });
    for (const tab of tabsOf(size)) {
      await toTop(page, size);
      await pick(page, size, tab);
      await loaded(page, size, tab);
      await toTop(page, size);
      if (OWN_INPUT.includes(tab)) continue;
      await typesInDock(page, size, tab);
      await readToEnd(page, size, tab);
      await typesInDock(page, size, `${tab}, at the end`);
    }
  });

  test(`an open Actions menu stands above the row of tabs and the message box, ${size}, at 390 px`, async ({ page }) => {
    // Without a question: under one the row of tabs starts below where the menu ends.
    await open(page, size, { asking: false });
    await issue(page, size).getByTestId('issue-action-overflow-button').first().click();
    const menu = page.getByRole('menu').first();
    await expect(menu).toBeVisible();
    // Until its read answers, the menu holds a disabled "Reading…" item, which takes no pointer.
    await expect(menu.getByTestId('plan-ahead-unread')).toHaveCount(0);
    const tabs = (await row(page, size).boundingBox())!;
    const box = (await menu.boundingBox())!;
    expect(box.y + box.height, 'the menu reaches over the row of tabs').toBeGreaterThan(tabs.y);
    expect(await menu.evaluate((element) => [...element.querySelectorAll('[role="menuitem"]')].filter((item) => {
      const rect = item.getBoundingClientRect();
      const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
      return rect.bottom <= window.innerHeight && !(hit && item.contains(hit));
    }).map((item) => item.textContent))).toEqual([]);
  });

  test(`at 1440 px the body scrolls and the ${size} does not`, async ({ page }) => {
    await open(page, size, { width: 1440 });
    await loaded(page, size, 'Overview');
    expect(await row(page, size).evaluate((element) => getComputedStyle(element).position)).toBe('static');
    expect(await shell(page, size).evaluate((element) => element.scrollHeight - element.clientHeight), 'the shell has no scroll range').toBeLessThanOrEqual(0);
    await press(tabOf(page, size, 'Activity'));
    await loaded(page, size, 'Activity');
    expect(await scrollTop(page, size), 'a press moves nothing').toBe(0);
    await press(tabOf(page, size, 'Overview'));
    await loaded(page, size, 'Overview');
    expect(await body(page, size).evaluate((element) => element.scrollHeight - element.clientHeight), 'the body has one').toBeGreaterThan(0);

    // The divider still has its limit, also with a stored height that no window has.
    await page.evaluate(() => localStorage.setItem('overdeck.ui.composerEditorHeight', '5000'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(issue(page, size).locator('[data-testid="composer-resize-frame"][data-composer-height-restored]')).toBeVisible();
    const view = (await issue(page, size).locator('[data-component="issue-detail"]').boundingBox())!;
    const editor = (await issue(page, size).locator('[data-composer-editor]').last().boundingBox())!;
    expect(editor.height).toBeLessThanOrEqual(view.height * 0.7);
  });
}

/** PAN-8234: every button of the page with the name of the drawer's ✕, and the one in the row of tabs. */
const closeButtons = (page: Page) => page.getByRole('button', { name: 'Close issue drawer' });
const closeInRow = (page: Page) => row(page, 'drawer').getByRole('button', { name: 'Close issue drawer' });
/** Where the body of the tab starts in the content of the drawer, which no scroll position changes. */
const bodyStart = async (page: Page) => (await body(page, 'drawer').boundingBox())!.y + await scrollTop(page, 'drawer');

test('the ✕ stays in reach, at 390 px', async ({ page }) => {
  await open(page, 'drawer');
  await loaded(page, 'drawer', 'Overview');
  for (const tab of ['Overview', 'Conversation']) {
    await toTop(page, 'drawer');
    await pick(page, 'drawer', tab);
    await loaded(page, 'drawer', tab);
    await toTop(page, 'drawer');
    await expect(closeButtons(page), `${tab}, at the top`).toHaveCount(1);
    const [rowHeight, start] = [(await row(page, 'drawer').boundingBox())!.height, await bodyStart(page)];

    await wheelToEnd(page, 'drawer');
    await expect(closeInRow(page), tab).toBeVisible();
    expect(await closeButtons(page).evaluateAll((buttons) => buttons.filter((button) => {
      const [box, frame] = [button.getBoundingClientRect(), button.closest('[data-issue-scroller]')!.getBoundingClientRect()];
      return box.bottom > frame.top && box.top < frame.bottom;
    }).length), `${tab}: one in sight`).toBe(1);
    const [tabs, box] = [(await row(page, 'drawer').boundingBox())!, (await closeInRow(page).boundingBox())!];
    expect(box.width, tab).toBeGreaterThanOrEqual(44);
    expect(box.height, tab).toBeGreaterThanOrEqual(44);
    expect(Math.abs(tabs.y + tabs.height - box.y - box.height), `${tab}: in the last line of the row`).toBeLessThanOrEqual(1.5);
    expect(await closeInRow(page).evaluate((element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      const [x, y] = [(left + right) / 2, (top + bottom) / 2];
      return [[x, y], [left + 2, y], [right - 2, y], [x, top + 2], [x, bottom - 2]].every(([atX, atY]) => element.contains(document.elementFromPoint(atX!, atY!)));
    }), `${tab}: nothing covers it`).toBe(true);
    expect(tabs.height, `${tab}: the row keeps its height`).toBe(rowHeight);
    expect(await bodyStart(page), `${tab}: the tab keeps its distance to the row`).toBeCloseTo(start, 0);
  }

  await toTop(page, 'drawer');
  await expect(closeButtons(page), 'back at the top').toHaveCount(1);
  await wheelToEnd(page, 'drawer');
  await closeInRow(page).click();
  await expect(page.getByTestId('issue-drawer')).toHaveCount(0);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await open(page, 'drawer');
  await wheelToEnd(page, 'drawer');
  await expect(closeInRow(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('issue-drawer')).toHaveCount(0);

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await open(page, 'drawer', { width: 1440 });
  await loaded(page, 'drawer', 'Overview');
  await innerBoxesToEnd(page, 'drawer');
  await expect(closeButtons(page), 'at 1440 px').toHaveCount(1);
});

const questionButton = (page: Page, size: Size) => row(page, size).getByRole('button', { name: 'Question' });
const slot = (page: Page, size: Size) => issue(page, size).locator('[data-section="NeedsYouSlot"]');

/** How much of the transcript is between the row of tabs and the lower edge of the shell, and how high its three highest messages are. */
async function transcript(page: Page, size: Size): Promise<{ shown: number; three: number }> {
  return body(page, size).evaluate((root) => {
    const frame = root.closest('[data-issue-scroller]')!.getBoundingClientRect();
    const rowBottom = root.parentElement!.querySelector('[data-section="DrawerTabs"]')!.getBoundingClientRect().bottom;
    const scroller = root.querySelector('[data-testid="messages-timeline-scroll"]')!;
    const box = scroller.getBoundingClientRect();
    const heights = [...scroller.querySelectorAll('[data-index]')].map((message) => message.getBoundingClientRect().height).sort((a, b) => b - a);
    return { shown: Math.min(box.bottom, frame.bottom) - Math.max(box.top, rowBottom), three: heights.slice(0, 3).reduce((sum, height) => sum + height, 0) };
  });
}

/** The end of the Conversation tab. */
async function endOfConversation(page: Page, size: Size): Promise<void> {
  await pick(page, size, 'Conversation');
  await loaded(page, size, 'Conversation');
  await innerBoxesToEnd(page, size);
  await wheelToEnd(page, size);
}

/** Is the part what a press at its middle reaches? */
const onTop = (part: Locator) => part.evaluate((element) => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
});

test('Question and the ✕ stand side by side in the row, drawer, at 390 px', async ({ page }) => {
  await open(page, 'drawer');
  await loaded(page, 'drawer', 'Overview');
  const rowHeight = (await row(page, 'drawer').boundingBox())!.height;
  await wheelToEnd(page, 'drawer');
  await expect(questionButton(page, 'drawer')).toBeVisible();
  await expect(closeInRow(page)).toBeVisible();
  const [asked, close] = [(await questionButton(page, 'drawer').boundingBox())!, (await closeInRow(page).boundingBox())!];
  expect(asked.x + asked.width, 'no overlap').toBeLessThanOrEqual(close.x + 0.5);
  expect(Math.abs(asked.y - close.y), 'side by side').toBeLessThanOrEqual(1);
  expect(await onTop(questionButton(page, 'drawer')), 'Question').toBe(true);
  expect(await onTop(closeInRow(page)), 'the ✕').toBe(true);
  expect((await row(page, 'drawer').boundingBox())!.height, 'the row keeps its height').toBe(rowHeight);
  // Its text stays in its place also in the font of another theme.
  for (const theme of ['ledger', 'broadsheet']) {
    expect(await questionButton(page, 'drawer').evaluate(async (element, name) => {
      document.documentElement.dataset['theme'] = name;
      await document.fonts.ready;
      return element.getBoundingClientRect().width - element.parentElement!.getBoundingClientRect().width;
    }, theme), theme).toBeLessThanOrEqual(0);
  }
});

for (const size of ['drawer', 'page'] as const) {
  test(`with a question, the transcript shows three messages, ${size}, at 390 px`, async ({ page }) => {
    for (const agents of [1, 5]) {
      for (const height of [844, 664]) {
        const name = `${agents} agents, ${height} px`;
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        await open(page, size, { agents, height });
        if (agents > 1) await pick(page, size, 'Conversation');
        if (agents > 1) await expect(body(page, size).getByTestId('issue-session-list').locator('li'), name).toHaveCount(agents);
        await endOfConversation(page, size);
        await expect.poll(async () => {
          const { shown, three } = await transcript(page, size);
          return three > 0 ? shown - three : -1;
        }, { message: name }).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test(`one press leads back to the question, ${size}, at 390 px`, async ({ page }) => {
    const { answers } = await open(page, size);
    await loaded(page, size, 'Overview');
    await expect(questionButton(page, size), 'the card is in sight').toHaveCount(0);
    for (const tab of ['Conversation', 'Overview']) {
      await toTop(page, size);
      await pick(page, size, tab);
      await loaded(page, size, tab);
      await wheelToEnd(page, size);
      await questionButton(page, size).click();
      await expect(questionButton(page, size), tab).toHaveCount(0);
      await expect(slot(page, size), tab).toBeFocused();
      await uncovered(page, size, card(page, size).getByText('Which project should open first?'), `${tab}: the title of the card`);
    }

    await card(page, size).getByRole('button', { name: /Ask every time/ }).click();
    await card(page, size).getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => answers.length).toBe(1);
    await expect(card(page, size)).toHaveCount(0);
    await wheelToEnd(page, size);
    await expect(questionButton(page, size), 'after the answer').toHaveCount(0);
    expect(answers).toHaveLength(1);
  });

  test(`without a question the Conversation tab stays as it was, ${size}, at 390 px`, async ({ page }) => {
    await open(page, size, { asking: false, tab: 'session' });
    await loaded(page, size, 'Conversation');
    await expect(body(page, size).locator('[contenteditable="true"]'), 'the input is whole in the window').toBeInViewport({ ratio: 1 });
    expect(await scrollTop(page, size)).toBe(0);
    await wheelToEnd(page, size);
    await expect(questionButton(page, size)).toHaveCount(0);
  });

  test(`at 1440 px a question gives the ${size} no Question and the pane no floor`, async ({ page }) => {
    await open(page, size, { width: 1440, tab: 'session' });
    await loaded(page, size, 'Conversation');
    await expect(questionButton(page, size)).toHaveCount(0);
    expect(await body(page, size).locator('[data-section="DrawerAgentSession"]').evaluate((element) => getComputedStyle(element).minHeight)).toBe('0px');
    await innerBoxesToEnd(page, size);
    await expect(questionButton(page, size), 'after a scroll').toHaveCount(0);
    await expect(closeButtons(page), 'only the ✕ of the drawer').toHaveCount(size === 'drawer' ? 1 : 0);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`pictures of a question at 390 px, ${theme}: the end of Conversation, and after Question`, async ({ page }) => {
    for (const size of ['drawer', 'page'] as const) {
      await open(page, size, { theme });
      await endOfConversation(page, size);
      await picture(page, `${size}-conversation-390-${theme}`, PICTURES_8234, 'PAN_8234_WRITE');
      await questionButton(page, size).click();
      await expect(questionButton(page, size)).toHaveCount(0);
      await picture(page, `${size}-question-390-${theme}`, PICTURES_8234, 'PAN_8234_WRITE');
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`pictures of a question at 1440 px, ${theme}`, async ({ page }) => {
    for (const size of ['drawer', 'page'] as const) {
      await open(page, size, { width: 1440, theme, tab: 'session' });
      await loaded(page, size, 'Conversation');
      await picture(page, `${size}-conversation-1440-${theme}`, PICTURES_8234, 'PAN_8234_WRITE');
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`pictures at 390 px, ${theme}: top, middle and end`, async ({ page }) => {
    for (const size of ['drawer', 'page'] as const) {
      await open(page, size, { theme });
      await loaded(page, size, 'Overview');
      await picture(page, `${size}-top-390-${theme}`);
      await shell(page, size).evaluate((element) => { element.scrollTop = (element.scrollHeight - element.clientHeight) / 2; });
      await rowAtTop(page, size, 'middle');
      await picture(page, `${size}-middle-390-${theme}`);
      await wheelToEnd(page, size);
      await picture(page, `${size}-end-390-${theme}`);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}
