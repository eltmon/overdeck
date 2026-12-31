/**
 * PAN-7454: the terminal of every kind of agent shows output, on a real Herdr.
 *
 * On Herdr an agent has a name (`agent-pan-1-review`) and a terminal handle
 * (`term_…`). The server once sent the handle where the page expects the name,
 * so every running reviewer's terminal stayed empty. Unit fixtures shaped like
 * tmux panes could not see it. This spec starts its own Herdr and dashboard
 * (`npm run build` first), seeds one agent of each kind, and reads what the
 * terminals show. Only the issue list is mocked, because the isolated server
 * drops an issue that no tracker knows. The session tree, the activity route
 * and every WebSocket are the real server's; mocking one would hide the bug.
 *
 * `UPDATE_SCREENSHOTS=1` writes the pictures in docs/screenshots/pan-7454.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { saveAgentStateSync } from '../../../lib/agents/agent-state.js';
import { createConversation } from '../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { claudeProjectDir, claudeProjectsRoot } from '../../../lib/runtimes/storage/claude-code.js';
import { appendSessionIdToHistory } from '../../../lib/session-history.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { isolatedSessionName, isolateHerdrEnv, startIsolatedHerdr, type HerdrPane, type IsolatedHerdr } from './fixtures/isolated-herdr.js';

const SHOTS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-7454');
// A prefix no real project has: the server also lists this machine's containers by issue prefix.
const ISSUE = 'TRM-9454';
const PROJECT = { key: 'terminals', name: 'Terminals' };
const CONVERSATION = '20261226-9454';
const FLYWHEEL = 'conv-flywheel';
const AGENTS = {
  planning: { id: 'planning-trm-9454', role: 'plan', row: 'Planning', marker: 'MARK-PLANNING-9454' },
  work: { id: 'agent-trm-9454', role: 'work', row: 'Work', marker: 'MARK-WORK-9454' },
  review: { id: 'agent-trm-9454-review', role: 'review', row: 'Review', marker: 'MARK-REVIEW-9454' },
  test: { id: 'agent-trm-9454-test', role: 'test', row: 'Test', marker: 'MARK-TEST-9454' },
} as const;

let root = '';
let herdr: IsolatedHerdr | undefined;
let dashboard: IsolatedDashboard | undefined;
const panes: Record<string, HerdrPane> = {};
test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 1440, height: 1200 }, colorScheme: 'dark' });

/** A registered project with one issue workspace, its agents (each with a transcript under `userHome`) and two conversations. */
function seed(home: string, userHome: string): void {
  const project = join(root, 'project');
  const workspace = join(project, 'workspaces', `feature-${ISSUE.toLowerCase()}`);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  mkdirSync(join(project, 'workspaces'), { recursive: true });
  git(project, 'init', '-b', 'main');
  writeFileSync(join(project, '.gitignore'), 'workspaces/\n');
  git(project, 'add', '.');
  git(project, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-m', 'init');
  git(project, 'worktree', 'add', '-b', `feature/${ISSUE.toLowerCase()}`, workspace);
  mkdirSync(join(workspace, '.pan/specs'), { recursive: true });
  writeFileSync(join(workspace, '.pan/specs', `2026-12-26-${ISSUE}-terminals.xbrief.json`), JSON.stringify({
    xBRIEFInfo: { version: '0.8' }, plan: { id: ISSUE.toLowerCase(), title: 'Terminals', status: 'running', items: [] },
  }));
  writeFileSync(join(home, 'projects.yaml'), `projects:\n  ${PROJECT.key}:\n    name: ${PROJECT.name}\n    path: ${project}\n    issue_prefix: TRM\n`);
  const saved = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
  try {
    const transcripts = claudeProjectDir(workspace, claudeProjectsRoot(userHome));
    mkdirSync(transcripts, { recursive: true });
    for (const { id, role } of Object.values(AGENTS)) {
      const sessionId = randomUUID();
      const line = { type: 'user', message: { role: 'user', content: `Transcript of ${id}` }, timestamp: new Date().toISOString(), uuid: randomUUID(), sessionId };
      const transcriptPath = join(transcripts, `${sessionId}.jsonl`);
      writeFileSync(transcriptPath, `${JSON.stringify(line)}\n`);
      saveAgentStateSync({ id, sessionId, issueId: ISSUE, workspace, harness: 'claude-code', role, model: 'claude-opus-5-6', status: 'running', startedAt: new Date().toISOString() });
      appendSessionIdToHistory(id, sessionId, 'observed', { path: transcriptPath });
    }
    createConversation({ name: CONVERSATION, tmuxSession: `conv-${CONVERSATION}`, cwd: project, harness: 'claude-code', title: 'Terminal conversation', workspaceId: null });
    createConversation({ name: FLYWHEEL, tmuxSession: FLYWHEEL, cwd: project, harness: 'claude-code', title: 'Flywheel', workspaceId: null });
  } finally {
    closeOverdeckDatabase();
    if (saved === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = saved;
  }
}

/** `type:presence` of each session of the issue, as the server's session tree has it now. */
async function presences(): Promise<string[]> {
  const response = await fetch(`${dashboard!.baseUrl}/api/session-trees?projects=${PROJECT.key}`);
  if (!response.ok) throw new Error(`session-trees answered ${response.status}`);
  const { trees } = await response.json() as { trees: Array<{ features: Array<{ sessions: Array<{ type: string; presence: string }> }> }> };
  return trees.flatMap((tree) => tree.features.flatMap((feature) => feature.sessions)).map((session) => `${session.type}:${session.presence}`);
}

test.beforeAll(async () => {
  test.setTimeout(300_000);
  isolateHerdrEnv();
  root = mkdtempSync(join(tmpdir(), 'pan-7454-'));
  const home = join(root, 'home');
  mkdirSync(home);
  herdr = await startIsolatedHerdr(home);
  seed(home, herdr.env.HOME!);
  for (const { id, role, marker } of Object.values(AGENTS)) panes[id] = await herdr.openPane({ agentId: id, role, issue: ISSUE, marker });
  panes.conversation = await herdr.openPane({ agentId: `conv-${CONVERSATION}`, role: 'conversation', marker: 'MARK-CONVERSATION-9454' });
  panes.flywheel = await herdr.openPane({ agentId: FLYWHEEL, role: 'conversation', marker: 'MARK-FLYWHEEL-9454' });
  dashboard = await startIsolatedDashboard({ home, env: herdr.env });
  // The server's first session tree can be empty; a page that reads it then waits for the next refresh.
  await expect.poll(() => presences(), { timeout: 60_000 }).toHaveLength(Object.keys(AGENTS).length);
});
test.afterAll(async () => {
  try { await dashboard?.stop(); } finally {
    try { await herdr?.stop(); } finally { if (root) rmSync(root, { recursive: true, force: true }); }
  }
});

const ISSUE_ROW = {
  issueId: ISSUE, title: 'Terminals of every agent', projectName: PROJECT.name, branch: `feature/${ISSUE.toLowerCase()}`,
  status: 'running', stateLabel: 'In Progress', state: 'working', agentStatus: 'running',
  hasPlanning: true, hasPrd: false, hasState: false, isShadow: false, isRally: false, resourceSources: ['workspace'],
  resourceDetails: {
    hasWorkspace: true, localBranchCount: 1, remoteBranchCount: 0, tmuxSessionCount: 0, prs: [], hasXbrief: true, hasTasks: false,
    hasPrd: false, dockerContainerCount: 0, actualBranch: null, branchDrifted: false, branchAheadOfMain: false, workspaceMissing: false,
    remoteAgent: null, conversations: [],
  },
};

/** xterm.js draws on a WebGL canvas; without one it uses the DOM, which a test can read. */
test.beforeEach(async ({ page }) => {
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: { issues: [ISSUE_ROW] } }));
  await page.addInitScript((issue) => {
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck:bots-hint-seen', 'true');
    localStorage.setItem(`mc-feature-expanded:${issue}`, 'true');
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      return kind === 'webgl2' ? null : (original as (...args: unknown[]) => unknown).call(this, kind, ...rest);
    } as typeof original;
  }, ISSUE);
});

const terminal = (page: Page) => page.locator('.xterm-rows:visible');
const banner = (page: Page) => page.getByRole('status').filter({ hasText: /session|terminal|Connection/ });
/**
 * The session names the page opens terminals under. Output alone does not prove
 * the name is right: the server also finds the agent of a live handle.
 */
function openedSessions(page: Page): string[] {
  const names: string[] = [];
  page.on('websocket', (socket) => {
    const url = new URL(socket.url());
    if (url.pathname === '/ws/terminal') names.push(url.searchParams.get('session') ?? '');
  });
  return names;
}
const shows = (page: Page, marker: string) => expect(terminal(page)).toContainText(marker, { timeout: 15_000 });

async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (process.env.UPDATE_SCREENSHOTS !== '1') return;
  mkdirSync(SHOTS, { recursive: true });
  await target.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/** The issue's rows in the left column of the project deck. */
async function openTree(page: Page): Promise<Locator> {
  await page.goto(`${dashboard!.baseUrl}/command-deck/${PROJECT.name}`);
  await page.getByTestId('left-list-tab-issues').click({ timeout: 30_000 });
  const item = page.locator(`[data-component="feature-item"][data-issue-id="${ISSUE}"]`);
  await expect(item).toBeVisible({ timeout: 30_000 });
  // On a first visit the unfolded row names its agents in one line; a press shows them (PAN-8276).
  await item.getByTestId('feature-late').click({ timeout: 30_000 });
  await expect(row(item, 'Review')).toBeVisible({ timeout: 30_000 });
  return item;
}

const row = (tree: Locator, name: string) =>
  tree.locator('button', { has: tree.page().locator('[data-section="agent-row-label"]', { hasText: new RegExp(`^${name}$`) }) });

/** Every text the terminal's banner has shown since this call. */
async function recordBanners(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __banners: string[] }).__banners = seen;
    new MutationObserver(() => {
      for (const node of document.querySelectorAll('[role="status"]')) {
        const text = node.textContent ?? '';
        if (text && seen.at(-1) !== text) seen.push(text);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  return () => page.evaluate(() => (window as unknown as { __banners: string[] }).__banners);
}

test('the fixture cannot reach the operator\'s Herdr', () => {
  expect(() => isolatedSessionName(join(homedir(), '.overdeck'))).toThrow(/live Herdr session/);
  expect(Object.keys(process.env).filter((key) => key.startsWith('HERDR_'))).toEqual([]);
});

const view = (page: Page, name: 'Terminal' | 'Conversation') =>
  page.getByRole('tab', { name, exact: true }).or(page.getByRole('button', { name, exact: true })).first();

for (const agent of Object.values(AGENTS)) {
  test(`the terminal of ${agent.id} shows its own output`, async ({ page }) => {
    const opened = openedSessions(page);
    const tree = await openTree(page);
    await expect(row(tree, agent.row).locator('[data-section="agent-row-status"]')).toHaveText('working');
    await row(tree, agent.row).click();
    await view(page, 'Terminal').click();
    await shows(page, agent.marker);
    expect(opened).toEqual([agent.id]);
    if (agent.role === 'review') await shoot(page, 'reviewer-terminal');
  });
}

test('the terminal of a conversation shows its own output', async ({ page }) => {
  await page.goto(`${dashboard!.baseUrl}/conv/${CONVERSATION}`);
  await view(page, 'Terminal').click({ timeout: 30_000 });
  await shows(page, 'MARK-CONVERSATION-9454');
});

test('the terminal of the Flywheel shows its own output', async ({ page }) => {
  await page.goto(`${dashboard!.baseUrl}/flywheel`);
  await view(page, 'Terminal').click({ timeout: 30_000 });
  await shows(page, 'MARK-FLYWHEEL-9454');
});

test('no session route answers with a terminal handle', async ({ page }) => {
  await openTree(page);
  for (const path of [`/api/session-trees?projects=${PROJECT.key}`, `/api/command-deck/activity/${ISSUE}?summary=1`]) {
    const text = await page.evaluate(async (url) => (await fetch(url)).text(), path);
    expect(text, path).toContain(AGENTS.review.id);
    expect(text, path).not.toContain('term_');
  }
});

test('a session nobody has says so, and stops after one retry', async ({ page }) => {
  const opened = openedSessions(page);
  await page.goto(`${dashboard!.baseUrl}/terminal/agent-trm-9454-nobody`);
  await expect(banner(page)).toContainText('Checking whether this session is still running…', { timeout: 15_000 });
  const banners = await recordBanners(page);
  await expect(banner(page)).toContainText('There is no terminal for this session.');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await shoot(page, 'terminal-not-found');
  await page.waitForTimeout(12_000);
  expect(opened.length).toBeLessThanOrEqual(2);
  expect((await banners()).join('|')).not.toContain('Connection lost');
});

test('a saved handle opens its agent, and a dead one says that it is gone', async ({ page }) => {
  await page.goto(`${dashboard!.baseUrl}/terminal/${panes[AGENTS.review.id]!.terminalId}`);
  await shows(page, AGENTS.review.marker);
  await page.goto(`${dashboard!.baseUrl}/terminal/term_0123456789abcd`);
  await expect(banner(page)).toContainText("This tab's terminal is gone. Open the agent from its issue.", { timeout: 15_000 });
});

test('an ended agent keeps its terminal open with a way to its conversation', async ({ page }) => {
  const tree = await openTree(page);
  await row(tree, AGENTS.work.row).click();
  await view(page, 'Terminal').click();
  await shows(page, AGENTS.work.marker);
  const banners = await recordBanners(page);
  await herdr!.closePane(panes[AGENTS.work.id]!.paneId);
  await expect(banner(page)).toContainText('This session has ended.', { timeout: 20_000 });
  expect((await banners()).join('|')).not.toContain('Connection lost');
  await page.getByRole('button', { name: 'Open conversation' }).click();
  await expect(page.getByText(`Transcript of ${AGENTS.work.id}`)).toBeVisible();
  await expect(terminal(page)).toHaveCount(0);
});

test('the rows say what each session does or how it ended', async ({ page }) => {
  await herdr!.closePane(panes[AGENTS.planning.id]!.paneId);
  await herdr!.setState(panes[AGENTS.test.id]!.paneId, 'idle');
  // The left column refreshes at its own pace; load it once the server has read both changes.
  await expect.poll(() => presences(), { timeout: 20_000 }).toEqual(expect.arrayContaining(['planning:ended', 'test:idle']));
  const tree = await openTree(page);
  const words = (name: string) => row(tree, name).locator('[data-section="agent-row-status"]');
  await expect(words('Planning')).toHaveText('ended · plan finalized', { timeout: 20_000 });
  await expect(words('Review')).toHaveText('working');
  await expect(words('Test')).toHaveText('idle', { timeout: 20_000 });
  const label = row(tree, 'Planning').locator('[data-section="agent-row-label"]');
  const fits = await label.evaluate((el) => ({ width: el.getBoundingClientRect().width, cut: el.scrollWidth > el.clientWidth }));
  expect(fits.width).toBeGreaterThan(0);
  expect(fits.cut).toBe(false);
  await page.setViewportSize({ width: 1440, height: 1500 });
  await row(tree, 'Planning').scrollIntoViewIfNeeded();
  await shoot(tree, 'session-rows');

  await page.goto(`${dashboard!.baseUrl}/command-deck/${PROJECT.name}/${ISSUE}?tab=conversation`);
  const list = page.getByTestId('issue-session-list');
  await expect(list.getByTestId(`issue-session-${AGENTS.review.id}`)).toContainText('working', { timeout: 30_000 });
  await expect(list.getByTestId(`issue-session-${AGENTS.planning.id}`)).toContainText('ended · plan finalized');
  await shoot(list, 'issue-sessions');
});
