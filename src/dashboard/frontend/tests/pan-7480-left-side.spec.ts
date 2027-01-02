/**
 * PAN-7480: the left side — a menu that folds to icons, one project line, and
 * conversations and issues as tabs or both at once. It also takes the pictures in
 * docs/screenshots/pan-7480/ and sweeps the left side for cut-off or overlapping
 * parts at 200 and 480 px in the three themes.
 *
 * The page gets its data from a seeded snapshot and mocked reads, and `/ws/rpc` is
 * closed, as in pan-7452-merged-words.spec.ts. `npm run build` first.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import { manyRows, threadRows, type ConversationPayload } from './fixtures/conversation-thread-rows.js';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { setLook, startLookDashboard } from './fixtures/theme-pages.js';

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-7480');
const NOW = new Date();
const PROJECTS = [
  { key: 'alpha', name: 'Alpha', path: '/workspaces/alpha', githubRepo: 'demo/alpha', issuePrefixes: ['ALP'] },
  { key: 'beta', name: 'Beta', path: '/workspaces/beta', githubRepo: 'demo/beta', issuePrefixes: ['BET'] },
];

interface IssueSeed { id: string; title: string; state: string; attention?: string; closeOut?: Record<string, unknown>; sessions?: Array<Record<string, unknown>> }

const session = (id: string, type: string, presence: string, extra: Record<string, unknown> = {}) => ({
  sessionId: id, type, role: type === 'planning' ? 'plan' : type, model: 'claude-opus-5-5', presence, status: presence === 'ended' ? 'stopped' : 'running',
  startedAt: new Date(NOW.getTime() - 3_600_000).toISOString(), duration: 3600, ...extra,
});
const inMinutes = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
const ISSUES: IssueSeed[] = [
  { id: 'ALP-1', title: 'Issue page hides what was done', state: 'working', attention: 'needs-you' },
  { id: 'ALP-2', title: 'The export stops at large files and says nothing about it', state: 'working', sessions: [session('agent-alp-2', 'work', 'active'), session('planning-alp-2', 'planning', 'ended')] },
  { id: 'ALP-3', title: 'Fewer requests at a start', state: 'in-review' },
  { id: 'ALP-4', title: 'Show the newest release first', state: 'merged', closeOut: { status: 'scheduled', closesAt: inMinutes(20) } },
  { id: 'ALP-5', title: 'Keep the draft when a send fails', state: 'merged', closeOut: { status: 'not-live' } },
  { id: 'ALP-6', title: 'Read the settings only once', state: 'merged', closeOut: { status: 'held', reason: 'a branch still has unmerged commits', needsYou: true } },
];
const manyIssues = (count: number): IssueSeed[] => Array.from({ length: count }, (_, n) => ({ id: `ALP-${n + 1}`, title: `Work item number ${n + 1} with a title that needs its room`, state: n % 5 === 4 ? 'merged' : 'in-review' }));

const usageWindow = (id: string, usedPercent: number) => ({
  id, kind: id, label: id === 'session' ? '5-hour' : 'Weekly', shortLabel: id === 'session' ? '5h' : 'Wk', usedPercent, resetsAt: inMinutes(140), windowMinutes: 300, modelScope: null, limitReached: false,
});
const usageProvider = (id: string, name: string, used: number) => ({
  id, name, plan: null, planLong: null, manageUsageUrl: '', activeAccountKey: `${id}:native`, preferredAccountKey: null,
  accounts: [{
    key: `${id}:native`, provider: id, label: name, email: null, isNative: true, plan: null, status: 'ok', error: null, stale: false, source: 'oauth',
    checkedAt: NOW.toISOString(), lastGoodAt: NOW.toISOString(), windows: [usageWindow('session', used), usageWindow('weekly', 20)], credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false,
  }],
});

/** Alpha's threads, and one conversation of Beta. */
const conversations = (rows = threadRows()): ConversationPayload[] => [
  ...rows,
  { ...rows[0]!, id: 9001, name: 'beta-one', title: 'Beta plans its first release', tmuxSession: 'conv-beta-one', cwd: '/workspaces/beta', projectKey: 'beta', parentConversationId: null, laneKey: null, pendingInputCount: 0, startedBy: 'operator' },
];

interface Seed { local?: Record<string, string>; issues?: IssueSeed[]; rows?: ConversationPayload[]; workspaces?: unknown[]; usage?: Array<ReturnType<typeof usageProvider>> }

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 900 }, timezoneId: 'UTC' });
test.beforeAll(async () => { dashboard = await startLookDashboard('blueprint'); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const WORKSPACE = {
  id: 'ws-7', projectId: 'alpha', kind: 'issue', origin: 'pipeline', name: 'feature-alp-7', issueId: 'ALP-7', title: 'Move both repositories to the new login', isFavorite: false, isArchived: false,
  lastAccessedAt: NOW.getTime(), memberProjects: ['alpha', 'beta'], pipeline: { state: 'working', agentLive: true },
};

async function seed(page: Page, { local = {}, issues = ISSUES, rows = conversations(), workspaces = [WORKSPACE], usage = [usageProvider('claude', 'Claude', 42), usageProvider('codex', 'Codex', 93)] }: Seed = {}): Promise<void> {
  const at = NOW.toISOString();
  const data = {
    sequence: 1, timestamp: at, agents: [], specialists: [], backendPanes: [],
    issues: issues.map(({ id, title, state }) => ({ id, identifier: id, title, labels: [], priority: 2, state: state === 'merged' ? 'in_review' : 'in_progress', status: 'In Progress', source: 'github', url: '', createdAt: at, updatedAt: at })),
    derivedIssueStates: issues.map(({ id, title: _title, sessions: _sessions, ...state }) => ({ issueId: id, ...state })),
    planUsage: { generatedAt: at, refreshMinutes: 5, claudePolling: true, providers: usage },
  };
  // Only what is missing: a reload in a test keeps what the page saved.
  await page.addInitScript((entries) => {
    for (const [key, value] of Object.entries(entries)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
  }, {
    'pan-snapshot-cache-v1': JSON.stringify({ data, timestamp: at, issuesStripped: false }),
    'overdeck.ui.theme': 'light',
    'overdeck.ui.leftColumnConversationOrigin': 'all',
    'overdeck.ui.sessionFeedSidebarOpen': 'false',
    'overdeck:bots-hint-seen': '1',
    ...local,
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  const reads: Record<string, unknown> = {
    '**/api/sync-status': { needed: false, banner: false },
    '**/api/settings/conversation-search/status': { enabled: false },
    '**/api/registered-projects': PROJECTS,
    '**/api/pipeline/membership*': { status: 'ok' },
    '**/api/workspace-registry': { workspaces },
    '**/api/conversations': rows,
    '**/api/conversations/pending-input': [],
    '**/api/costs/summary*': { week: { totalCost: 0 }, today: { totalCost: 0 } },
    '**/api/github/identities': { ghLogin: null, appSlug: null, owners: [{ owner: 'demo', projects: PROJECTS.map(({ key, name, githubRepo }) => ({ key, name, repo: githubRepo, mode: 'app', actor: 'overdeck-agent', detail: '' })) }] },
    '**/api/issues/resource-allocated*': issues.map(({ id, title }) => ({
      issueId: id, title, projectName: 'Alpha', branch: `feature/${id.toLowerCase()}`, status: 'idle', stateLabel: 'Todo', agentStatus: null, hasPlanning: false, hasPrd: false, hasState: false, isShadow: false, sessions: [],
    })),
    '**/api/session-trees?*': { trees: [{ projectKey: 'Alpha', features: issues.map(({ id, title, sessions = [] }) => ({ issueId: id, title, sessions })) }] },
  };
  for (const [url, json] of Object.entries(reads)) await page.route(url, (route) => route.fulfill({ json }));
}

async function goto(page: Page, route: string): Promise<void> {
  await page.goto(`${dashboard.baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('left-column')).toBeAttached({ timeout: 30_000 });
  await page.evaluate(() => { document.getElementById('pan-recovery-overlay')?.remove(); return document.fonts.ready; });
}
async function open(page: Page, route = '/command-deck/Alpha', options: Seed = {}): Promise<void> {
  await seed(page, options);
  await goto(page, route);
}

const tab = (page: Page, list: 'conversations' | 'issues') => page.getByTestId(`left-list-tab-${list}`);
const issueRow = (page: Page, id: string) => page.locator(`[data-component="feature-item"][data-issue-id="${id}"]`);
const widthOf = (locator: Locator) => locator.evaluate((el) => el.getBoundingClientRect().width);
const heightOf = (locator: Locator) => locator.evaluate((el) => el.getBoundingClientRect().height);
const placeOf = (page: Page, testId: string) => page.getByTestId(testId).evaluate((el) => Math.round(el.scrollTop));
const showBoth = (page: Page) => page.getByTestId('left-lists-both').click();

/** What a reader sees wrong on the left side: parts beyond their column, or controls over each other. */
function leftSideProblems(): string[] {
  const found: string[] = [];
  const column = document.querySelector('[data-testid="left-column"]')!;
  const parts = [...column.querySelectorAll<HTMLElement>('[data-testid="left-menu"], [data-testid="left-column-lists"]')];
  const seen = (el: Element) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const nameOf = (el: Element) => el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? el.textContent!.trim().slice(0, 30);
  for (const part of parts) {
    const box = part.getBoundingClientRect();
    for (const el of part.querySelectorAll<HTMLElement>('*')) {
      if (!seen(el)) continue;
      const own = el.getBoundingClientRect();
      if (own.width === 0 || el.matches('[data-testid="left-column-resize"]')) continue;
      // The words of a row are cut at its line (PAN-7616); the line itself is checked.
      if (el.parentElement?.closest('[data-testid="issue-state-words"]')) continue;
      if (own.right > box.right + 1 || own.left < box.left - 1) found.push(`${nameOf(el)} leaves ${nameOf(part)}`);
      // A scroller moves up and down only.
      if (/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollWidth > el.clientWidth + 1) found.push(`${nameOf(el)} scrolls sideways by ${el.scrollWidth - el.clientWidth} px`);
    }
    for (const el of part.querySelectorAll<HTMLElement>('[role="tab"] span, [data-testid^="left-list-heading"] span, [data-testid="issues-controls"] button')) {
      if (seen(el) && el.scrollWidth > el.clientWidth) found.push(`"${el.textContent}" is cut off`);
    }
    const controls = [...part.querySelectorAll<HTMLElement>('button, select, input')].filter((el) => seen(el) && !el.closest('[data-component="feature-item"], [data-component="conversation-list-rows"]'));
    controls.forEach((a, index) => {
      for (const b of controls.slice(index + 1)) {
        if (a.contains(b) || b.contains(a)) continue;
        // "Back to tabs" lies in the room that the heading leaves for it.
        if ([a, b].some((el) => el.dataset.testid === 'left-lists-both') && [a, b].some((el) => el.dataset.testid?.startsWith('left-list-heading'))) continue;
        const [p, q] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
        if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 1) found.push(`${nameOf(a)} covers ${nameOf(b)}`);
      }
    });
  }
  return found;
}

/** How far the list is from its end, once it has left its top and stood still for 30 frames. */
const distanceAtRest = (scroller: Locator) => scroller.evaluate(async (el) => {
  for (let still = 0, place = ''; still < 30;) {
    await new Promise(requestAnimationFrame);
    const now = `${el.scrollTop} of ${el.scrollHeight}`;
    still = el.scrollTop > 0 && now === place ? still + 1 : 0;
    place = now;
  }
  return el.scrollHeight - el.scrollTop - el.clientHeight;
});

test.describe('the menu', () => {
  test('is icons at first; the names open, stay after a reload, and every entry has a tooltip and a state', async ({ page }) => {
    await open(page);
    const menu = page.getByTestId('left-menu');
    expect(await widthOf(menu)).toBe(52);
    // Without the event stream the number comes after 5 s, marked as not complete (PAN-7795).
    await expect(page.getByTestId('sidebar-work')).toHaveAccessibleName(/^Work, \d+\+ need you$/, { timeout: 15_000 });
    await expect(page.getByTestId('sidebar-work-dot')).toBeVisible();
    await expect(page.getByTestId('sidebar-usage')).toHaveAccessibleName('Usage, 93% used');

    await page.getByTestId('sidebar-backlog').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Backlog');
    await page.mouse.move(900, 500);
    await page.getByTestId('sidebar-bots').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('sidebar-settings-pinned')).toBeFocused();
    await expect(page.getByRole('tooltip')).toHaveText('Settings');

    await page.getByRole('button', { name: 'Show names' }).click();
    expect(await widthOf(menu)).toBe(204);
    await expect(page.getByTestId('left-nav-files')).toHaveText(/^Files.*Shift.*E$/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Hide names' })).toBeVisible({ timeout: 30_000 });
    expect(await widthOf(menu)).toBe(204);
  });

  test('More, Help and the hints stand beside the narrow menu, whole', async ({ page }) => {
    await open(page, '/command-deck/Alpha', { local: { 'overdeck:bots-hint-seen': '' } });
    await page.evaluate(() => { localStorage.removeItem('overdeck:bots-hint-seen'); window.dispatchEvent(new Event('overdeck:bots-hint-seen')); });
    const right = await widthOf(page.getByTestId('left-menu'));
    const whole = async (locator: Locator) => {
      await expect(locator).toBeVisible();
      const box = (await locator.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(right - 8);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(900);
      expect(await locator.evaluate((el) => { const own = el.getBoundingClientRect(); return document.elementsFromPoint(own.left + 12, own.top + 12).some((hit) => el.contains(hit)) || getComputedStyle(el.parentElement!).pointerEvents === 'none'; })).toBe(true);
    };
    await whole(page.getByRole('note'));
    await page.getByTestId('left-nav-more').click();
    await whole(page.getByTestId('left-nav-more-menu'));
    await page.keyboard.press('Escape');
    await page.getByTestId('left-menu-help').click();
    await whole(page.getByTestId('left-menu-help-menu'));
    await page.getByTestId('left-column-version').click();
    const updater = page.getByRole('dialog', { name: 'Overdeck update' });
    await expect(updater).toBeVisible();
    await page.waitForTimeout(400); // longer than a tooltip needs, which would take the Escape
    await page.keyboard.press('Escape');
    await expect(updater).toHaveCount(0);
    await page.getByTestId('left-menu-help').click();
    await page.getByTestId('left-column-shortcuts').click();
    await expect(page.getByRole('dialog', { name: /shortcut/i })).toBeVisible();
  });

  const names = { 'overdeck.ui.leftMenuOpen': 'true' };
  const detailed = {
    ...names,
    // The notices are dismissed: one would come up over the menu.
    'overdeck.ui.planUsage': JSON.stringify({ mode: 'detailed', dismissedNotices: ['consent', 'new-providers'] }),
  };
  const sixProviders = ['Claude', 'Codex', 'Cursor', 'Copilot', 'Gemini', 'Kimi'].map((name, n) => usageProvider(name.toLowerCase(), name, 20 + n));
  for (const { state, width = 1440, ...options } of [
    { state: 'icons' },
    { state: 'names', local: names },
    { state: 'names with detailed usage of six providers', local: detailed, usage: sixProviders },
    { state: 'lists folded', local: { 'overdeck.ui.leftColumnCollapsed': 'true' } },
    { state: 'drawer with names', local: names, width: 800 },
  ]) {
    test(`scrolls its top in a short window and keeps its bottom in view (${state})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, '/command-deck/Alpha', options);
      if (width < 900) await page.getByTestId('topbar-open-navigation').click();
      const usage = options.usage && page.getByTestId('plan-usage-widget');
      // The 35 % limit does not apply in a tall window: the rows have their own limit of 220 px.
      if (usage) await expect.poll(async () => Math.abs(await heightOf(usage) - 253)).toBeLessThanOrEqual(2);
      for (const height of [520, 420, 320]) {
        await page.setViewportSize({ width, height });
        for (const id of ['sidebar-machines', 'sidebar-bots', 'sidebar-settings-pinned', 'left-menu-help']) {
          await expect(page.getByTestId(id), `${id} at ${height} px`).toBeInViewport({ ratio: 1 });
        }
        if (usage) expect(await usage.getByRole('button', { name: 'Usage', exact: true }).evaluate((el) => el.scrollHeight > el.clientHeight), `the rows at ${height} px`).toBe(true);
        if (height !== 420) continue;
        const top = page.getByTestId('left-menu-top');
        expect(await top.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
        await top.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await expect(top.getByRole('button').last()).toBeInViewport();
      }
    });
  }
});

test.describe('widths', () => {
  test('the list column is 350 px, drags from 200 to 480 px, and [ folds it away', async ({ page }) => {
    await open(page);
    const lists = page.getByTestId('left-column-lists');
    expect(await widthOf(lists)).toBe(350);
    const drag = async (to: number) => {
      const handle = (await page.getByTestId('left-column-resize').boundingBox())!;
      await page.mouse.move(handle.x + 4, 500);
      await page.mouse.down();
      await page.mouse.move(to, 500, { steps: 3 });
      await page.mouse.up();
    };
    await drag(1000);
    expect(await widthOf(lists)).toBe(480);
    await drag(60);
    expect(await widthOf(lists)).toBe(200);

    await page.mouse.move(900, 500);
    await page.keyboard.press('[');
    await expect(lists).toHaveCount(0);
    const menu = page.getByTestId('left-menu');
    await expect(menu.getByTestId('project-switcher')).toHaveAccessibleName('Alpha');
    await expect(menu.getByRole('button', { name: 'New conversation' })).toBeVisible();
    await page.keyboard.press('[');
    expect(await widthOf(lists)).toBe(200);
  });

  test('while the lists are folded, a project is renamed in a card beside the menu', async ({ page }) => {
    await open(page, '/command-deck/Alpha', { local: { 'overdeck.ui.leftColumnCollapsed': 'true' } });
    await page.getByTestId('project-switcher').click();
    await page.getByTestId('project-switcher-rename').click();
    const field = page.getByRole('textbox', { name: 'Rename Alpha' });
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport({ ratio: 1 });
    expect(await widthOf(field)).toBeGreaterThan(180);
    expect((await field.boundingBox())!.x).toBeGreaterThan(52);
    await page.keyboard.press('Escape');
    await expect(field).toHaveCount(0);
    await expect(page.getByTestId('project-switcher')).toBeVisible();
  });

  test('Settings keeps its section list beside the default left side and the Activity feed', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, '/settings', { local: { 'overdeck.ui.sessionFeedSidebarOpen': 'true' } });
    await expect(page.getByTestId('activity-feed')).toBeVisible();
    // The page waits for its settings before it draws the list.
    await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible({ timeout: 30_000 });
  });

  test('the page beside it keeps 480 px', async ({ page }) => {
    await page.setViewportSize({ width: 940, height: 800 });
    await open(page, '/command-deck/Alpha', { local: { 'overdeck.ui.leftColumnWidth': '480', 'overdeck.ui.leftMenuOpen': 'true' } });
    expect(await widthOf(page.getByTestId('left-column'))).toBe(460);
    expect(await widthOf(page.getByTestId('left-menu'))).toBe(204);
  });
});

test('the project line names where New starts, renames in place, and its menu has the facts', async ({ page }) => {
  await open(page, '/command-deck/__all-projects__', { local: { 'overdeck.ui.lastProjectKey': 'Beta' } });
  await expect(page.getByTestId('new-conversation-target')).toHaveText('New starts in Beta');
  await page.getByTestId('project-switcher').click();
  await page.getByTestId('project-switcher-row-Alpha').click();
  await expect(page.getByTestId('new-conversation-target')).toHaveCount(0);

  const line = page.getByTestId('left-column-lists');
  await line.getByTestId('new-conversation-caret').click();
  await expect(page.getByTestId('new-conversation-menu').getByTestId('new-conversation-summary')).toHaveText(/ · /);
  await page.keyboard.press('Escape');

  await page.getByTestId('project-switcher').click();
  await expect(page.getByTestId('project-switcher-menu').getByTestId('project-identity-chip')).toHaveText('demo · overdeck-agent');
  let renamed = '';
  await page.route('**/api/projects/alpha/rename', (route) => {
    renamed = (route.request().postDataJSON() as { name: string }).name;
    return route.fulfill({ status: 409, json: { error: 'That name is taken' } });
  });
  await page.getByTestId('project-switcher-rename').click();
  await expect(page.getByTestId('project-rename')).toBeFocused();
  await page.keyboard.type('Omega');
  await page.keyboard.press('Enter');
  await expect(line.getByRole('alert')).toHaveText('That name is taken');
  expect(renamed).toBe('Omega');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('project-switcher-name')).toHaveText('Alpha');
});

test.describe('tabs', () => {
  test('have a count and one dot, move by keyboard, and a switch keeps every row', async ({ page }) => {
    await open(page);
    await expect(tab(page, 'issues')).toHaveAccessibleName('Issues, 6, 2 need you, 1 working', { timeout: 15_000 }); // PAN-7795: no dots for the first 5 s without the event stream
    await expect(page.getByTestId('left-list-dot-issues')).toHaveClass(/bg-state-needs-you/);
    await expect(tab(page, 'conversations')).toHaveAccessibleName(/^Conversations, \d+, 1 needs you, \d+ working$/);

    await expect(page.locator('[data-component="conversation-list-rows"] [data-index]').first()).toBeVisible();
    await page.evaluate(() => {
      const marked = window as unknown as { rows: Element[]; added: number };
      marked.rows = [...document.querySelectorAll('[data-component="conversation-list-rows"] [data-index], [data-component="feature-item"]')];
      marked.added = 0;
      new MutationObserver((records) => {
        for (const { addedNodes } of records) for (const node of addedNodes) if (node instanceof Element && node.matches('[data-index], [data-component="feature-item"]')) marked.added += 1;
      }).observe(document.querySelector('[data-testid="left-column-panes"]')!, { childList: true, subtree: true });
    });
    await tab(page, 'conversations').focus();
    for (const [key, list] of [['ArrowRight', 'issues'], ['ArrowLeft', 'conversations'], ['End', 'issues'], ['Home', 'conversations'], ['ArrowRight', 'issues']] as const) {
      await page.keyboard.press(key);
      await expect(tab(page, list)).toBeFocused();
      await expect(tab(page, list)).toHaveAttribute('aria-selected', 'true');
    }
    await expect(issueRow(page, 'ALP-1')).toBeVisible();
    await expect(page.locator('[data-conversation-name="ask"]')).toBeHidden();
    // The next Tab goes into this list, not into the one behind it.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement!.closest('[role="tabpanel"]')?.id)).toBe('left-list-issues');
    expect(await page.evaluate(() => {
      const marked = window as unknown as { rows: Element[]; added: number };
      return { added: marked.added, gone: marked.rows.filter((row) => !row.isConnected).length, rows: marked.rows.length > 10 };
    })).toEqual({ added: 0, gone: 0, rows: true });
  });

  test('tab, filter and place are kept per project, also after a reload', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 600 });
    await open(page, '/command-deck/Alpha', { issues: manyIssues(60) });
    const pickProject = async (name: string) => {
      await page.getByTestId('project-switcher').click();
      await page.getByTestId(`project-switcher-row-${name}`).click();
      await expect(page.getByTestId('project-switcher-name')).toHaveText(name);
    };
    await tab(page, 'issues').click();
    await page.getByTestId('issues-merged').scrollIntoViewIfNeeded();
    await page.getByTestId('left-column-lower').evaluate((el) => { el.scrollTop = 700; });
    await page.getByTestId('issues-filter').click();
    await page.getByRole('menuitemradio', { name: 'All' }).click();

    await pickProject('Beta');
    await expect(tab(page, 'conversations')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('conversations-filter').click();
    await page.getByTestId('conversation-scope-all').click();
    const filter = page.getByTestId('conversations-filter');
    await expect(filter).toHaveAccessibleName('Filter conversations, now Everything · Started by: All');

    const expectAlpha = async () => {
      await expect(tab(page, 'issues')).toHaveAttribute('aria-selected', 'true');
      await expect.poll(() => placeOf(page, 'left-column-lower')).toBe(700);
      await tab(page, 'conversations').click();
      await expect(filter).toHaveAccessibleName('Filter conversations, now Started by: All');
      await tab(page, 'issues').click();
      expect(await placeOf(page, 'left-column-lower')).toBe(700);
    };
    await pickProject('Alpha');
    await expectAlpha();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(issueRow(page, 'ALP-1')).toBeAttached({ timeout: 30_000 });
    await expectAlpha();
    await pickProject('Beta');
    await expect(tab(page, 'conversations')).toHaveAttribute('aria-selected', 'true');
    await expect(filter).toHaveAccessibleName('Filter conversations, now Everything · Started by: All');
  });

  test('the conversations keep their place too, behind the other tab and after a reload', async ({ page }) => {
    await open(page, '/command-deck/Alpha', { rows: conversations(manyRows(300)) });
    await expect(page.locator('[data-component="conversation-list-rows"] [data-index]').first()).toBeVisible();
    const scroller = page.getByTestId('left-column-conversations');
    await scroller.hover();
    await page.mouse.wheel(0, 3000);
    await expect.poll(() => placeOf(page, 'left-column-conversations')).toBeGreaterThan(2000);
    await page.waitForTimeout(300);
    const place = await placeOf(page, 'left-column-conversations');
    await tab(page, 'issues').click();
    await tab(page, 'conversations').click();
    expect(await placeOf(page, 'left-column-conversations')).toBe(place);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-component="conversation-list-rows"] [data-index]').first()).toBeAttached({ timeout: 30_000 });
    // The rows above are estimates again after a reload, so the place can be a row or two away.
    await expect.poll(async () => Math.abs(await placeOf(page, 'left-column-conversations') - place)).toBeLessThan(120);
  });
});

test.describe('links', () => {
  const chosen = (page: Page) => page.getByRole('tab', { selected: true }).and(page.locator('[id^="left-list-tab"]'));

  test('/conv/<id> opens Conversations and an issue link opens Issues with its row in view', async ({ page }) => {
    await open(page, '/command-deck/Alpha/ALP-55', { issues: manyIssues(100), local: { 'overdeck.ui.leftLists': JSON.stringify({ projects: { Alpha: { tab: 'conversations' } } }) } });
    await expect(chosen(page)).toHaveAccessibleName(/^Issues/);
    // ALP-55 is a merged one: its closed line opens as well.
    await expect(page.getByTestId('issues-merged')).toHaveAttribute('aria-expanded', 'true');
    await expect(issueRow(page, 'ALP-55')).toBeInViewport();

    await goto(page, '/conv/1');
    await expect(page.getByTestId('project-switcher-name')).toHaveText('Alpha', { timeout: 30_000 });
    await expect(chosen(page)).toHaveAccessibleName(/^Conversations/);
  });

  for (const leave of ['a reload', 'a project change and Back', 'another page and Back'] as const) {
    test(`an issue link opens its tab once: ${leave} leaves the tab chosen since`, async ({ page }) => {
      await open(page, '/command-deck/Alpha/ALP-2');
      await expect(chosen(page)).toHaveAccessibleName(/^Issues/);
      await expect(issueRow(page, 'ALP-2')).toBeInViewport();
      await tab(page, 'conversations').click();
      if (leave === 'a reload') {
        await page.reload({ waitUntil: 'domcontentloaded' });
      } else {
        if (leave === 'a project change and Back') {
          await page.getByTestId('project-switcher').click();
          await page.getByTestId('project-switcher-row-Beta').click();
          await expect(page.getByTestId('project-switcher-name')).toHaveText('Beta');
        } else {
          await page.getByTestId('left-menu').getByRole('button', { name: 'Backlog' }).click();
          await expect(page).toHaveURL(/\/backlog$/);
        }
        await page.goBack();
      }
      await expect(page).toHaveURL(/\/command-deck\/Alpha\/ALP-2$/);
      await expect(page.getByTestId('project-switcher-name')).toHaveText('Alpha', { timeout: 30_000 });
      await expect(page.locator('[data-component="conversation-list-rows"] [data-index]').first()).toBeAttached({ timeout: 30_000 });
      await page.waitForTimeout(1_500); // the link is applied after the projects are read
      await expect(chosen(page)).toHaveAccessibleName(/^Conversations/);
    });
  }

  test('a link followed inside the page opens the tab in the project the conversation belongs to', async ({ page }) => {
    const issuesEverywhere = JSON.stringify({ projects: { Alpha: { tab: 'issues' }, Beta: { tab: 'issues' } } });
    await open(page, '/command-deck/Alpha', { local: { 'overdeck.ui.leftLists': issuesEverywhere } });
    await expect(chosen(page)).toHaveAccessibleName(/^Issues/);
    await page.evaluate(() => { history.pushState(null, '', '/conv/9001'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByTestId('project-switcher-name')).toHaveText('Beta');
    await expect(chosen(page)).toHaveAccessibleName(/^Conversations/);
  });

  test('a reveal opens a folded part; a Stage tab, Back and a reload leave the chosen tab', async ({ page }) => {
    await open(page);
    await page.locator('[data-conversation-name="guide"]').getByTestId('conversation-title').click();
    await expect(page).toHaveURL(/\/conv\//);
    await tab(page, 'issues').click();
    await page.getByRole('tab', { name: 'Home' }).click();
    await expect(page).toHaveURL(/\/command-deck\/Alpha$/);
    await expect(chosen(page)).toHaveAccessibleName(/^Issues/);
    await page.goBack();
    await expect(page).toHaveURL(/\/conv\//);
    await expect(chosen(page)).toHaveAccessibleName(/^Issues/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(chosen(page)).toHaveAccessibleName(/^Issues/, { timeout: 30_000 });

    await showBoth(page);
    await page.getByTestId('left-list-heading-issues').click();
    await expect(page.getByTestId('left-list-heading-issues')).toHaveAttribute('aria-expanded', 'false');
    await page.evaluate(() => { history.pushState(null, '', '/command-deck/Alpha/ALP-3'); dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByTestId('left-list-heading-issues')).toHaveAttribute('aria-expanded', 'true');
    await expect(issueRow(page, 'ALP-3')).toBeInViewport();
  });
});

test('both lists at once: the line moves by pointer and keys, parts fold, and a reload keeps it', async ({ page }) => {
  await open(page);
  await showBoth(page);
  await expect(page.getByTestId('left-lists-both')).toBeFocused();
  const [upper, lower] = [page.getByTestId('left-list-conversations'), page.getByTestId('left-list-issues')];
  const divider = page.getByTestId('left-column-split-divider');
  expect(Math.abs(await heightOf(upper) - await heightOf(lower))).toBeLessThanOrEqual(1);
  await expect(page.locator('[data-conversation-name="ask"]')).toBeVisible();
  await expect(issueRow(page, 'ALP-1')).toBeVisible();

  const before = await heightOf(upper);
  const box = (await divider.boundingBox())!;
  await page.mouse.move(box.x + 100, box.y + 4);
  await page.mouse.down();
  await page.mouse.move(box.x + 100, box.y - 116, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs(before - 120 - await heightOf(upper))).toBeLessThan(8);
  await page.mouse.move(900, 500);
  await divider.focus();
  const dragged = await heightOf(upper);
  await page.keyboard.press('ArrowDown');
  await expect.poll(async () => await heightOf(upper) - dragged).toBeGreaterThan(25);
  // Neither part gets smaller than 160 px.
  for (let press = 0; press < 12; press++) await page.keyboard.press('ArrowUp');
  await expect.poll(() => heightOf(upper)).toBeGreaterThanOrEqual(159);
  const saved = await heightOf(upper);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(divider).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => Math.abs(await heightOf(upper) - saved)).toBeLessThan(2);
  await page.getByTestId('left-list-heading-issues').click();
  expect(await heightOf(lower)).toBe(34);
  await expect(divider).toHaveCount(0);
  await expect(issueRow(page, 'ALP-1')).toBeHidden();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('left-list-heading-issues')).toHaveAttribute('aria-expanded', 'false', { timeout: 30_000 });
  await page.getByTestId('left-list-heading-issues').click();
  await divider.dblclick();
  await expect.poll(async () => Math.abs(await heightOf(upper) - await heightOf(lower))).toBeLessThanOrEqual(1);
});

test('the issues: open ones first, one line for merged ones, one for workspaces, and three filters', async ({ page }) => {
  await open(page);
  await tab(page, 'issues').click();
  const listed = () => page.locator('[data-component="feature-item"]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-issue-id')));
  // ALP-6 is merged, but a person has to act.
  await expect.poll(listed).toEqual(['ALP-1', 'ALP-2', 'ALP-3', 'ALP-6']);
  await expect(page.getByTestId('issues-merged')).toHaveAccessibleName('Merged, nothing to do, 2');
  await page.getByTestId('issues-merged').click();
  await expect(issueRow(page, 'ALP-4').getByTestId('issue-state-words')).toHaveText(/^Merged, closes by itself in \d+ min$/);
  await expect(issueRow(page, 'ALP-5').getByTestId('issue-state-words')).toHaveText('Merged, waits for a restart');
  await expect(page.getByTestId('project-facts')).toHaveCount(0);

  await page.getByTestId('sidebar-workspaces-toggle').click();
  await expect(page.getByTestId('sidebar-ticket-workspace-ws-7')).toContainText('Move both repositories to the new login');

  await page.getByTestId('issues-show-needs-you').click();
  await expect.poll(listed).toEqual(['ALP-1', 'ALP-6']);
  await expect(page.getByTestId('sidebar-workspaces')).toHaveCount(0);
  await page.getByTestId('issues-show-working').click();
  await expect.poll(listed).toEqual(['ALP-2']);
  await expect(issueRow(page, 'ALP-2').getByTestId('issue-row-dot')).toHaveAttribute('data-dot', 'working');
  await issueRow(page, 'ALP-2').getByRole('button', { name: 'Expand sessions' }).click();
  await expect(issueRow(page, 'ALP-2').getByText('working', { exact: true })).toBeVisible();
  await expect(issueRow(page, 'ALP-2').getByText(/^ended/)).toBeVisible();
});

// PAN-7144 asked for this room; Workspaces took it then.
for (const viewport of [{ width: 1366, height: 768 }, { width: 1500, height: 1200 }]) {
  test(`the chosen list has the whole height below the tabs at ${viewport.width}x${viewport.height}, and its last row is reachable`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await open(page, '/command-deck/Alpha', { rows: conversations(manyRows(60)), issues: manyIssues(40) });
    const scroller = page.getByTestId('left-column-conversations');
    await expect(page.locator('[data-component="conversation-list-rows"] [data-index]').first()).toBeVisible();
    // Above the rows: the project line, the tabs and one row of controls.
    expect(await heightOf(page.getByTestId('left-column-lists')) - await heightOf(scroller)).toBeLessThan(140);
    await scroller.hover();
    // One turn is enough: the rows drawn at the end get their real heights after it, and the list goes along (PAN-7537).
    await page.mouse.wheel(0, 6000);
    expect(await distanceAtRest(scroller)).toBeLessThan(2);
    await expect(page.locator('[data-component="conversation-list-rows"] [data-index]').last()).toBeInViewport();
    await expect(page.getByTestId('left-column-lists').getByTestId('new-conversation-button')).toBeInViewport({ ratio: 1 });
    const lastRow = await page.locator('[data-component="conversation-list-rows"] [data-index]').last().getAttribute('data-index');
    // The end does not hold a reader who turns back up.
    await page.mouse.wheel(0, -120);
    expect(await distanceAtRest(scroller)).toBeGreaterThan(100);
    // The keyboard reaches both ends too: the focused row is in view, whole.
    for (const key of ['Home', 'End']) {
      await scroller.locator('[role="treeitem"][data-conversation-name]').last().focus();
      await page.keyboard.press(key);
      await expect.poll(() => scroller.evaluate((el, edge) => (edge === 'Home' ? el.scrollTop < 60 : el.scrollHeight - el.scrollTop - el.clientHeight < 60), key)).toBe(true);
      await expect(page.locator('[role="treeitem"]:focus')).toBeInViewport({ ratio: 0.98 });
    }
    // Also when the second jump starts before the first one has settled.
    const focusedRow = () => page.evaluate(() => document.activeElement?.closest('[data-index]')?.getAttribute('data-index') ?? 'none');
    for (let round = 0; round < 6; round++) {
      await page.keyboard.press('Home');
      await page.waitForFunction(() => document.activeElement?.closest('[data-index]')?.getAttribute('data-index') === '0');
      await page.keyboard.press('End');
      await page.waitForTimeout(450); // longer than a jump keeps its row in view
      await expect.poll(focusedRow, `round ${round}`).toBe(lastRow);
      await expect(page.locator('[role="treeitem"]:focus')).toBeInViewport({ ratio: 0.98 });
    }
    // The wheel wins over a jump that has not settled.
    await scroller.hover();
    await page.keyboard.press('Home');
    await page.waitForFunction(() => document.activeElement?.closest('[data-index]')?.getAttribute('data-index') === '0');
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(450);
    expect(await placeOf(page, 'left-column-conversations')).toBeGreaterThan(300);
  });
}

test('an animated scroll of the list ends at its last row too', async ({ page }) => {
  // A fresh page: rows that were measured before hide the fault (PAN-7537).
  await open(page, '/command-deck/Alpha', { rows: conversations(manyRows(60)) });
  const scroller = page.getByTestId('left-column-conversations');
  const rows = page.locator('[data-component="conversation-list-rows"] [data-index]');
  await expect(rows.first()).toBeVisible();
  const events = await scroller.evaluateHandle((el) => {
    const seen = { count: 0 };
    el.addEventListener('scroll', () => { seen.count += 1; });
    el.scrollBy({ top: 6000, behavior: 'smooth' });
    return seen;
  });
  // The list rests on its former end for 150 ms before it goes on, so this polls.
  await expect.poll(() => distanceAtRest(scroller)).toBeLessThan(2);
  expect(await events.evaluate((seen) => seen.count)).toBeGreaterThan(5);
  await expect(rows.last()).toBeInViewport();
});

test.describe('touch', () => {
  /** A finger along the middle of `pane`, from a conversation row. `Input.synthesizeScrollGesture` moves nothing with a touch source. */
  async function swipe(cdp: CDPSession, pane: Locator, direction: 'up' | 'down'): Promise<void> {
    const box = (await pane.boundingBox())!;
    const x = box.x + box.width / 2;
    const [near, to] = (direction === 'up' ? [0.85, 0.15] : [0.15, 0.85]).map((part) => box.y + box.height * part) as [number, number];
    // The middle of the nearest row: a heading or a gap between rows can lie at `near`.
    const from = await pane.evaluate((el, y) => [...el.querySelectorAll('[data-conversation-name]')]
      .map((row) => row.getBoundingClientRect())
      .map((row) => row.top + row.height / 2)
      .reduce((best, middle) => Math.abs(middle - y) < Math.abs(best - y) ? middle : best), near);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: from }] });
    for (let step = 1; step <= 20; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: from + (to - from) * step / 20 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  for (const { place, device } of [
    { place: 'beside the page', device: { hasTouch: true } },
    { place: 'in the drawer', device: { hasTouch: true, isMobile: true, viewport: { width: 800, height: 1000 } } },
  ]) {
    test.describe(place, () => {
      test.use(device);
      test(`a swipe scrolls the conversations to the last row and back, and opens none (${place})`, async ({ page }) => {
        await open(page, '/command-deck/Alpha', { rows: conversations(manyRows(60)) });
        if (place === 'in the drawer') await page.getByTestId('topbar-open-navigation').click();
        const scroller = page.getByTestId('left-column-conversations');
        const rows = page.locator('[data-component="conversation-list-rows"] [data-index]');
        await expect(rows.first()).toBeVisible();
        const url = page.url();
        const opened = await page.evaluateHandle(() => {
          const seen: string[] = [];
          for (const type of ['click', 'dragstart']) document.addEventListener(type, () => seen.push(type), true);
          return seen;
        });
        const cdp = await page.context().newCDPSession(page);

        await swipe(cdp, scroller, 'up');
        // Before `distanceAtRest`, which waits until the test's limit on a list that does not move.
        await expect.poll(() => placeOf(page, 'left-column-conversations')).toBeGreaterThan(200);
        for (let swipes = 1; swipes < 4 && await distanceAtRest(scroller) >= 2; swipes++) await swipe(cdp, scroller, 'up');
        expect(await distanceAtRest(scroller)).toBeLessThan(2);
        await expect(rows.last()).toBeInViewport();

        const end = await placeOf(page, 'left-column-conversations');
        await swipe(cdp, scroller, 'down');
        await expect.poll(() => placeOf(page, 'left-column-conversations')).toBeLessThan(end - 200);
        expect(await opened.jsonValue()).toEqual([]);
        expect(page.url()).toBe(url);
      });
    });
  }
});

test('Page Down and Page Up go through the conversations page by page', async ({ page }) => {
  await open(page, '/command-deck/Alpha', { rows: conversations(manyRows(60)) });
  const scroller = page.getByTestId('left-column-conversations');
  const focusedRow = page.locator('[role="treeitem"]:focus');
  /** The list indexes of the focused row and of the first and last conversations in view. */
  const view = () => scroller.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const indexOf = (row: Element | null) => Number(row?.closest('[data-index]')?.getAttribute('data-index') ?? -1);
    const seen = [...el.querySelectorAll('[data-conversation-name]')]
      .filter((row) => { const own = row.getBoundingClientRect(); return own.bottom > box.top + 1 && own.top < box.bottom - 1; })
      .map(indexOf);
    return { focused: indexOf(document.activeElement), first: Math.min(...seen), last: Math.max(...seen) };
  });
  /** Presses `key` and waits until the focus has moved `direction` to a row that is whole in view. */
  const press = async (key: string, direction: 1 | -1) => {
    const before = await view();
    await page.keyboard.press(key);
    await expect.poll(async () => ((await view()).focused - before.focused) * direction, key).toBeGreaterThan(0);
    await expect(focusedRow).toBeInViewport({ ratio: 0.98 });
    return { before, after: await view() };
  };
  const pressUntil = async (key: string, direction: 1 | -1, end: number) => {
    for (let presses = 0; (await view()).focused !== end; presses++) {
      expect(presses, `${key} does not reach row ${end}`).toBeLessThan(30);
      const { before, after } = await press(key, direction);
      // The press skips no row.
      if (direction === 1) expect(after.first).toBeLessThanOrEqual(before.last + 1);
      else expect(after.last).toBeGreaterThanOrEqual(before.first - 1);
    }
  };

  await scroller.locator('[role="treeitem"][data-conversation-name]').first().focus();
  const first = (await view()).focused;
  for (let presses = 0; presses < 20; presses++) await press('ArrowDown', 1);
  await press('End', 1);
  const last = (await view()).focused;
  await press('Home', -1);
  expect((await view()).focused).toBe(first);

  await pressUntil('PageDown', 1, last);
  await pressUntil('PageUp', -1, first);
});

test('300 conversations and 100 issues: few rows are mounted, and a tab switch mounts none', async ({ page }) => {
  await open(page, '/command-deck/Alpha', { rows: conversations(manyRows(300)), issues: manyIssues(100) });
  const rows = page.locator('[data-component="conversation-list-rows"] [data-index]');
  await expect(rows.first()).toBeVisible();
  await page.getByTestId('left-column-conversations').hover();
  for (let step = 0; step < 10; step++) {
    await page.mouse.wheel(0, 700);
    await page.waitForTimeout(50);
    expect(await rows.count()).toBeLessThan(60);
  }
  await expect.poll(() => placeOf(page, 'left-column-conversations')).toBeGreaterThan(5000);
  const mountedBy = (action: () => Promise<void>) => page.evaluate(() => {
    const counted = window as unknown as { mounted: number };
    counted.mounted = 0;
    new MutationObserver((records) => {
      for (const { addedNodes } of records) for (const node of addedNodes) if (node instanceof Element && (node.matches('[data-index], [data-component="feature-item"]') || node.querySelector('[data-index], [data-component="feature-item"]'))) counted.mounted += 1;
    }).observe(document.querySelector('[data-testid="left-column-panes"]')!, { childList: true, subtree: true });
  }).then(action).then(() => page.evaluate(() => (window as unknown as { mounted: number }).mounted));
  expect(await mountedBy(async () => {
    for (const list of ['issues', 'conversations', 'issues'] as const) { await tab(page, list).click(); await page.waitForTimeout(150); }
  })).toBe(0);
});

test('below 900 px the drawer holds both parts, and the names lie over the list', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 800 });
  await open(page, '/command-deck/Alpha', { local: { 'overdeck.ui.leftMenuOpen': 'true' } });
  const column = page.getByTestId('left-column');
  await expect(column).toBeHidden();
  const opener = page.getByTestId('topbar-open-navigation');
  await opener.click();
  const menu = page.getByTestId('left-menu');
  const lists = page.getByTestId('left-column-lists');
  expect(await widthOf(menu)).toBe(52);
  const place = (await lists.boundingBox())!;
  await page.getByRole('button', { name: 'Show names' }).click();
  expect(await widthOf(menu)).toBe(204);
  expect(await lists.boundingBox()).toEqual(place);
  await page.screenshot({ path: `${PICTURES}/drawer-light.png`, animations: 'disabled' });
  await page.keyboard.press('Escape');
  expect(await widthOf(menu)).toBe(52);
  await expect(column).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(column).toBeHidden();
  await expect(opener).toBeFocused();
  await opener.click();
  await setLook(page, 'blueprint', true);
  await page.getByRole('button', { name: 'Show names' }).click();
  await page.screenshot({ path: `${PICTURES}/drawer-dark.png`, animations: 'disabled' });
});

test('nothing is cut off or overlaps at 200 and 480 px in the three themes; pictures of each state', async ({ page }) => {
  test.setTimeout(240_000);
  await open(page, '/command-deck/Alpha');
  const setWidth = (width: number) => page.getByTestId('left-column-lists').evaluate((el, w) => { el.style.width = `${w}px`; }, width);
  const click = (testId: string) => page.getByTestId(testId).click();
  const pickFilter = async (menu: string, entry: Locator) => { await click(menu); await entry.click(); };
  const states: Array<[name: string, width: number, enter: () => Promise<void>, leave?: () => Promise<void>]> = [
    ['icons-conversations', 350, async () => {}],
    ['conversations-everything', 350, () => pickFilter('conversations-filter', page.getByTestId('conversation-scope-all')), () => pickFilter('conversations-filter', page.getByTestId('conversation-scope-active'))],
    ['conversations-favorites', 350, () => page.getByRole('button', { name: /^Favorites/ }).click(), () => page.getByTestId('left-conversations').getByRole('button', { name: 'All', exact: true }).click()],
    ['conversations-200', 200, async () => {}],
    ['conversations-480', 480, async () => {}],
    ['names-issues', 350, async () => { await click('left-menu-toggle'); await click('left-list-tab-issues'); await click('issues-merged'); }, async () => { await click('issues-merged'); await click('left-menu-toggle'); }],
    ['issues-needs-you', 350, () => click('issues-show-needs-you')],
    ['issues-working', 350, () => click('issues-show-working'), () => click('issues-show-open')],
    ['issues-200', 200, async () => {}],
    ['issues-480', 480, async () => {}],
    ['both-lists', 350, () => showBoth(page)],
    ['both-lists-200', 200, async () => {}],
    ['one-part-folded', 350, () => click('left-list-heading-conversations'), async () => { await click('left-list-heading-conversations'); await showBoth(page); await click('left-list-tab-conversations'); }],
    ['lists-folded', 350, async () => { await page.mouse.move(900, 500); await page.keyboard.press('['); }, async () => { await page.keyboard.press('['); }],
  ];
  for (const theme of ['blueprint', 'broadsheet', 'ledger'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await setLook(page, theme, mode === 'dark');
      for (const [name, width, enter, leave] of states) {
        await enter();
        if (name !== 'lists-folded') await setWidth(width);
        await page.mouse.move(900, 500);
        await expect.poll(() => page.evaluate(leftSideProblems), { message: `${name}, ${theme}, ${mode}` }).toEqual([]);
        if (theme === 'blueprint') await page.screenshot({ path: `${PICTURES}/${name}-${mode}.png`, clip: { x: 0, y: 0, width: 760, height: 900 }, animations: 'disabled' });
        await leave?.();
      }
    }
  }
});
