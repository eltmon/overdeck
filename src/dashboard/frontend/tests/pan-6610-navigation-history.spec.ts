/** Real outer history traversal against a branch-built, isolated dashboard. Run npm run build first. */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import type { BrowserTabSnapshot, ConversationChanges } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const project = { key: 'history-fixture', name: 'history-fixture', path: '/repos/history-fixture' };
const homePath = `/command-deck/${project.key}`;
const now = new Date().toISOString();
const conversations = ['A', 'B'].map((letter, index) => ({
  id: 66101 + index, name: `history-${letter}`, title: `History ${letter}`, cwd: project.path,
  projectKey: project.key, tmuxSession: `history-${letter}`, status: 'ended', sessionAlive: false,
  issueId: null, createdAt: now, endedAt: now, lastAttachedAt: null, harness: 'codex',
}));
const issue = {
  issueId: 'HIST-1', title: 'Fixture workspace', projectName: project.name, branch: 'feature/hist-1',
  status: 'running', stateLabel: 'Todo', agentStatus: null, hasPlanning: true, hasPrd: false,
  hasState: false, isShadow: false, resourceSources: ['workspace'],
  resourceDetails: { hasWorkspace: true, localBranchCount: 1, remoteBranchCount: 0,
    tmuxSessionCount: 0, prs: [], hasXbrief: false, hasTasks: false, dockerContainerCount: 0 },
};
let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => {
  mkdirSync(join(root, '.pan/test'), { recursive: true });
  const scratch = mkdtempSync(join(root, '.pan/test/browser-history-'));
  const home = join(scratch, 'home');
  mkdirSync(home);
  dashboard = await startIsolatedDashboard({ home });
});
test.afterAll(async () => { await dashboard?.stop(); });

async function openFixture(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack || error.message));
    page.on('console', message => {
      if (message.type() === 'error' && /^(TypeError|ReferenceError|Error:)/.test(message.text())) errors.push(message.text());
    });
    const session = await context.request.post(`${dashboard.baseUrl}/api/dashboard/session`, {
      headers: { Origin: dashboard.baseUrl },
    });
    expect(session.ok()).toBeTruthy();
    expect((await context.cookies()).some(cookie => cookie.name === 'overdeck_session')).toBeTruthy();
    await page.addInitScript(() => {
      localStorage.setItem('overdeck:bots-hint-seen', '1');
      localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
      const timestamp = new Date().toISOString();
      localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ timestamp,
        data: { sequence: 1, timestamp, specialists: [], backendPanes: [], derivedIssueStates: [], issues: [], agents: [] },
      }));
    });
    await page.routeWebSocket(/\/ws\/rpc/, ws => ws.close());
    await page.routeWebSocket(/\/ws\/browser/, ws => ws.close());
    await page.route('**/api/registered-projects', route => route.fulfill({ json: [project] }));
    await page.route('**/api/issues/resource-allocated*', route => route.fulfill({ json: [issue] }));
    await page.route('**/api/pipeline/membership?*', route => route.fulfill({ json: { status: 'ok' } }));
    await page.route('**/api/conversations', route => route.fulfill({ json: conversations }));
    await page.route('**/api/conversations/*', route => {
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1)!);
      return route.fulfill({ json: conversations.find(c => String(c.id) === id || c.name === id) ?? {} });
    });
    await page.route('**/api/conversations/pending-input', route => route.fulfill({ json: [] }));
    await page.route('**/api/conversations/history-*/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/changes')) return route.fulfill({ json: {
        conversation: path.split('/')[3], repoRoot: project.path, rootId: null, branch: 'main', scope: 'conversation',
        uncommitted: [], commits: [], totals: { files: 0, additions: 0, deletions: 0, uncommittedFiles: 0, commitsLocal: 0, commitsPushed: 0 },
      } satisfies ConversationChanges });
      if (path.endsWith('/messages')) {
        const letter = path.includes('history-A') ? 'A' : 'B';
        return route.fulfill({ json: { messages: [{ id: `message-${letter}`, role: 'assistant',
          text: `Visible transcript ${letter}. [Fixture website](https://history.example.test/)`, createdAt: now,
        }], workLog: [], streaming: false } });
      }
      return route.fulfill({ json: [] });
    });
    await page.route('**/api/workspaces/HIST-1', route => route.fulfill({ json: {} }));
    await page.route('**/api/browser/settings', route => route.fulfill({ json: { openLinksIn: 'overdeck' } }));
    await page.route('**/api/browser/history**', route => route.fulfill({ json: { entries: [], nextCursor: null } }));
    await page.route('**/api/browser/dev-servers?**', route => route.fulfill({ json: {
      discovery: 'on', unreachable: [], servers: [{ label: 'History dev server', url: 'http://localhost:5173/',
        port: 5173, status: 'running', source: 'configured', owner: { kind: 'issue', issueId: 'HIST-1' },
        machine: null, pid: null, processName: null, stoppable: false }],
    } }));
    let opens = 0;
    const tabs = new Map<string, BrowserTabSnapshot>();
    await page.route('**/api/browser/tabs**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/browser/tabs') {
        if (route.request().method() === 'POST') {
          const input = route.request().postDataJSON();
          const tab: BrowserTabSnapshot = { tabId: `fixture-tab-${++opens}`, owner: input.owner, profileId: 'default',
            executionHost: { kind: 'local' }, navStatus: { _tag: 'Success', url: input.url ?? 'https://history.example.test/', title: 'Fixture web page' },
            lifecycle: { _tag: 'Unloaded', reason: 'restored' }, canGoBack: false, canGoForward: false,
            viewport: { width: 1280, height: 720 }, hidden: false, agent: null, createdAt: now, updatedAt: now };
          tabs.set(tab.tabId, tab);
          return route.fulfill({ json: tab });
        }
        const owner = url.searchParams.get('conversation') ?? url.searchParams.get('issue');
        const owned = [...tabs.values()].filter(tab => {
          const value = tab.owner as { name?: string; issueId?: string };
          return value.name === owner || value.issueId === owner;
        });
        return route.fulfill({ json: { tabs: owned, defaultExecutionHost: { kind: 'local' } } });
      }
      const tab = tabs.get(url.pathname.split('/')[4]);
      return route.fulfill({ json: tab ?? {} });
    });
    await page.goto(`${dashboard.baseUrl}${homePath}`);
    await expect(page.getByRole('tablist', { name: 'Workspace panes' }).getByRole('tab', { name: 'Home' })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-conversation-name="history-A"]')).toBeVisible();
    return { context, page, errors, opens: () => opens };
  } catch (error) { await context.close(); throw error; }
}
const tabs = (page: Page) => page.getByRole('tablist', { name: 'Workspace panes' });
const historyLength = (page: Page) => page.evaluate(() => history.length);
const paneId = (page: Page) => page.evaluate(() => history.state?.overdeckDeck?.paneId as string);
async function expectDestination(page: Page, name: 'Home' | 'History A' | 'History B' | 'Browser') {
  await expect(tabs(page).getByRole('tab', { name: new RegExp(`^${name}`), selected: true })).toBeVisible();
  const pane = page.locator(`[data-pane-id="${await paneId(page)}"]`);
  await expect(pane).toBeVisible();
  if (name.startsWith('History')) {
    const letter = name.at(-1)!;
    await expect(page).toHaveURL(new RegExp(`/conv/${letter === 'A' ? 66101 : 66102}$`));
    await expect(pane.getByText(`Visible transcript ${letter}.`, { exact: false })).toBeVisible();
  } else {
    await expect(page).toHaveURL(`${dashboard.baseUrl}${homePath}`);
    if (name === 'Browser') await expect(pane.locator('[data-browser-pane]')).toBeVisible();
    else await expect(pane.getByRole('region', { name: 'Browser', exact: true })).toBeVisible();
  }
}
async function selectConversation(page: Page, letter: 'A' | 'B') {
  await page.locator(`[data-conversation-name="history-${letter}"]`).click();
  await expectDestination(page, `History ${letter}`);
}

test('Home → A → B → Browser retraces three Back and Forward visits', async ({ browser }) => {
  const fixture = await openFixture(browser);
  const { page, context, errors } = fixture;
  try {
    await expectDestination(page, 'Home');
    const start = await historyLength(page);
    await selectConversation(page, 'A');
    expect(await historyLength(page)).toBe(start + 1);
    await selectConversation(page, 'B');
    expect(await historyLength(page)).toBe(start + 2);
    await page.getByRole('button', { name: 'Browser', exact: true }).click();
    await expectDestination(page, 'Browser');
    expect(await historyLength(page)).toBe(start + 3);
    const browserPane = await paneId(page);
    for (const name of ['History B', 'History A', 'Home'] as const) {
      await page.goBack();
      await expectDestination(page, name);
      if (name === 'History B') await page.screenshot({ path: join(root, '.pan/test/navigation-history-back.png') });
    }
    for (const name of ['History A', 'History B', 'Browser'] as const) {
      await page.goForward();
      await expectDestination(page, name);
    }
    expect(await paneId(page)).toBe(browserPane);
    expect(await historyLength(page)).toBe(start + 3);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('transcript links, existing-pane selection and Browser reload preserve the visit', async ({ browser }) => {
  const { page, context, errors } = await openFixture(browser);
  try {
    await selectConversation(page, 'B');
    const start = await historyLength(page);
    await page.getByRole('link', { name: 'Fixture website' }).click();
    await expectDestination(page, 'Browser');
    const browserPane = await paneId(page);
    expect(await historyLength(page)).toBe(start + 1);
    await tabs(page).getByRole('tab', { name: /^Browser/ }).click();
    expect(await historyLength(page)).toBe(start + 1);
    await page.reload();
    await expectDestination(page, 'Browser');
    expect(await paneId(page)).toBe(browserPane);
    await page.goBack();
    await expectDestination(page, 'History B');
    await page.getByRole('button', { name: 'Browser', exact: true }).click();
    await expectDestination(page, 'Browser');
    expect(await paneId(page)).toBe(browserPane);
    expect(await historyLength(page)).toBe(start + 1);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('a dev-server opens one visit; closed panes fall back without reopening browser resources', async ({ browser }) => {
  const { page, context, errors, opens } = await openFixture(browser);
  try {
    const start = await historyLength(page);
    await page.getByRole('button', { name: /HIST-1 History dev server/ }).click();
    await expectDestination(page, 'Browser');
    expect(await historyLength(page)).toBe(start + 1);
    await selectConversation(page, 'B');
    const beforeClose = await historyLength(page);
    const browserTab = tabs(page).getByRole('tab', { name: /^Browser/ });
    await browserTab.getByRole('button', { name: /close/i }).click();
    expect(await historyLength(page)).toBe(beforeClose);
    const opened = opens();
    await page.goBack();
    await expectDestination(page, 'Home');
    expect(opens()).toBe(opened);
    expect(await historyLength(page)).toBe(beforeClose);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
