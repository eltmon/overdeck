/**
 * PAN-8083, PAN-8234, PAN-8265: one issue with long content in every tab, and the helpers that scroll it and measure it,
 * for the specs about the issue that scrolls as a whole.
 *
 * On an isolated dashboard with the seed of PAN-8027. Every write is answered here.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page } from '@playwright/test';
import { seedIssuePlaces } from './issue-places.js';
import { minutesAgo, type SeededIssue } from './simple-issue.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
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
export const LAST_MESSAGE = 'This is the last message of the session.';
const SCREEN = '> Run the tests of the project list\r\n\r\n  12 passed (12)\r\n\r\n> ';

interface AskedQuestion { question: string; context?: string; options: Array<{ label: string; description?: string }> }

/** One question with four explained answers. */
export const LONG_QUESTION: AskedQuestion[] = [{
  question: 'Which project should open first?',
  context: 'Both are open now.',
  options: ['The last one', 'The first in the list', 'The newest', 'Ask every time'].map((label) => ({ label, description: 'It also says what happens to the projects that are open now, and what a restart changes for each of them.' })),
}];

const issueWith = (asked: AskedQuestion[] | null, agents = 1): SeededIssue => ({
  id: 'PAN-101', title: TITLE, issue: { state: 'in_progress', status: 'In Progress', hasPlan: true },
  agents: [
    { id: 'agent-pan-101', lastActivity: minutesAgo(4), ...(asked ? { hasPendingQuestion: true, pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: minutesAgo(3), questions: asked } } : {}) },
    ...AGENT_IDS.slice(1, agents).map((id) => ({ id, status: 'stopped' as const, lastActivity: minutesAgo(50) })),
  ],
  derived: { state: 'working', agentLive: true, ...(asked ? { attention: 'needs-you' } : {}), pr: PR, branch: { name: 'feature/pan-101', pushed: true, aheadOfMain: 2 } } as SeededIssue['derived'],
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

export type Size = 'drawer' | 'page';

export interface OpenOptions { width?: number; height?: number; asking?: boolean; questions?: AskedQuestion[]; agents?: number; tab?: string; theme?: 'light' | 'dark';
  /** Just before the page loads: a route that this adds wins over those of the seed. */
  before?: () => Promise<void> }

/** Opens the issue on a tab. `answers` has each answer to the question; no write reaches the server. */
export async function openIssue(page: Page, baseUrl: string, size: Size, { width = 390, height, asking = true, questions = LONG_QUESTION, agents = 1, tab = 'overview', theme = 'light', before }: OpenOptions = {}): Promise<{ answers: unknown[] }> {
  await seedIssuePlaces(page, { theme, issues: [issueWith(asking ? questions : null, agents)] });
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
  await page.setViewportSize({ width, height: height ?? (width === 390 ? 844 : 1100) });
  const address = size === 'drawer' ? `/work/board?issue=PAN-101&tab=${tab}` : `/command-deck/overdeck/PAN-101?tab=${tab}`;
  await before?.();
  await page.goto(`${baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
  await expect(issue(page, size).getByTestId('drawer-tabs')).toBeVisible({ timeout: 30_000 });
  if (asking) await expect(card(page, size).getByRole('button', { name: questions.at(-1)!.options.at(-1)!.label }).last()).toBeAttached({ timeout: 30_000 });
  // The drawer slides and scales in.
  await page.waitForTimeout(300);
  return { answers };
}

export const issue = (page: Page, size: Size): Locator => (size === 'drawer' ? page.getByTestId('issue-drawer') : page.locator('main'));
/** What scrolls when the window is narrow: the drawer, or the box of the full page. */
export const shell = (page: Page, size: Size): Locator => (size === 'drawer' ? page.getByTestId('issue-drawer') : page.locator('main [data-component="issue-detail"]').locator('xpath=..'));
export const card = (page: Page, size: Size) => issue(page, size).getByTestId('question-card-subject');
export const row = (page: Page, size: Size) => issue(page, size).locator('[data-section="DrawerTabs"]');
export const body = (page: Page, size: Size) => issue(page, size).locator('[data-section="Detail Tabs"] + div');
export const dockBox = (page: Page, size: Size) => issue(page, size).locator('[data-message-dock] [contenteditable="true"]');
export const scrollTop = (page: Page, size: Size) => shell(page, size).evaluate((element) => element.scrollTop);
export const toTop = (page: Page, size: Size) => shell(page, size).evaluate((element) => { element.scrollTop = 0; });

/** The wheel over the row of tabs, which is always on the screen, until the issue is at its end. */
export async function wheelToEnd(page: Page, size: Size): Promise<void> {
  await row(page, size).hover({ position: { x: 4, y: 4 } });
  await expect.poll(async () => {
    await page.mouse.wheel(0, 2_000);
    return shell(page, size).evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  }, { timeout: 15_000 }).toBeLessThanOrEqual(1);
}

/** Every box inside the tab that has a limit of its own goes to its end. */
export async function innerBoxesToEnd(page: Page, size: Size): Promise<void> {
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
export async function uncovered(page: Page, size: Size, part: Locator, name: string): Promise<void> {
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
export async function typesInDock(page: Page, size: Size, name: string): Promise<void> {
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
export const tabOf = (page: Page, size: Size, label: string) => issue(page, size).getByTestId(`drawer-tab-${label === 'Conversation' ? 'session' : label.toLowerCase()}`);

export async function pick(page: Page, size: Size, label: string): Promise<void> {
  const tab = tabOf(page, size, label);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

/** A press by the element itself: Playwright's click scrolls the element into view first, and that would move the issue. */
export const press = (part: Locator) => part.evaluate((element: HTMLElement) => element.click());

export const twoFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));

export async function startsUnderRow(page: Page, size: Size, name: string): Promise<void> {
  await expect.poll(async () => {
    const [tabs, content] = [(await row(page, size).boundingBox())!, (await body(page, size).boundingBox())!];
    return Math.abs(Math.round(content.y - tabs.y - tabs.height));
  }, { message: `${name}: the tab starts below the row of tabs` }).toBeLessThanOrEqual(1);
}

export const TABS = ['Overview', 'Conversation', 'Tasks', 'Plan', 'Changes', 'Repositories', 'Activity', 'Discussion', 'Skills'];
export const tabsOf = (size: Size) => (size === 'page' ? [...TABS, 'Folder'] : TABS);
/** These two have an input of their own, in the body, and no message box below. */
export const OWN_INPUT = ['Conversation', 'Folder'];

/** Waits for what a tab shows, and opens what a person opens to see all of it. */
export async function loaded(page: Page, size: Size, tab: string): Promise<void> {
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
export async function readToEnd(page: Page, size: Size, tab: string): Promise<void> {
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
export async function rowAtTop(page: Page, size: Size, name: string): Promise<void> {
  await expect.poll(async () => {
    const [frame, tabs, content] = [(await shell(page, size).boundingBox())!, (await row(page, size).boundingBox())!, (await body(page, size).boundingBox())!];
    const dock = (await issue(page, size).locator('[data-message-dock]').boundingBox())?.height ?? 0;
    const expected = Math.max(0, frame.height - (tabs.height + content.height + dock));
    return Math.abs(Math.round(tabs.y - frame.y - expected));
  }, { message: `${name}: the row of tabs is at the top edge` }).toBeLessThanOrEqual(1);
}

/** Nothing scrolls sideways. A terminal and a wide table have their own scroller. */
export async function fits(page: Page, size: Size, name: string): Promise<void> {
  expect(await shell(page, size).evaluate((element) => [document.documentElement, element].filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.tagName)), name).toEqual([]);
}

/** With the variable `write` set to 1. */
export async function picture(page: Page, name: string, folder: string, write: string): Promise<void> {
  if (process.env[write] !== '1') return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(folder, `${name}.png`), animations: 'disabled' });
}

/** PAN-8234: every button of the page with the name of the drawer's ✕, and the one in the row of tabs. */
export const closeButtons = (page: Page) => page.getByRole('button', { name: 'Close issue drawer' });
export const closeInRow = (page: Page) => row(page, 'drawer').getByRole('button', { name: 'Close issue drawer' });

export const questionButton = (page: Page, size: Size) => row(page, size).getByRole('button', { name: 'Question' });
export const slot = (page: Page, size: Size) => issue(page, size).locator('[data-section="NeedsYouSlot"]');

/** How much of the transcript is between the row of tabs and the lower edge of the shell, and how high its three highest messages are. */
export async function transcript(page: Page, size: Size): Promise<{ shown: number; three: number }> {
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
export async function endOfConversation(page: Page, size: Size): Promise<void> {
  await pick(page, size, 'Conversation');
  await loaded(page, size, 'Conversation');
  await innerBoxesToEnd(page, size);
  await wheelToEnd(page, size);
}

/** Is the part what a press at its middle reaches? */
export const onTop = (part: Locator) => part.evaluate((element) => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
});

/** The items of an open menu that something covers. */
export const coveredItems = (menu: Locator) => menu.evaluate((element) => [...element.querySelectorAll('[role="menuitem"]')].filter((item) => {
  const rect = item.getBoundingClientRect();
  const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
  return rect.bottom <= window.innerHeight && !(hit && item.contains(hit));
}).map((item) => item.textContent));
