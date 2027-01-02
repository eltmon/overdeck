/**
 * PAN-7134: the nine seeded pages every theme spec opens, and the elements it must find on them.
 *
 * Shared by `pan-7134-theme-parity.spec.ts` (Ledger and Broadsheet look as recorded), the local
 * pixel comparison and the Blueprint specs. `npm run build` first: the isolated dashboard serves
 * `dist`.
 *
 * The pages must look the same on every machine, so the browser clock is fixed at `NOW`, `/ws/rpc`
 * is closed (the store comes from a seeded snapshot), the server runs with an empty `HOME`, and
 * each read that reports on the machine itself gets a fixed answer (`HOST_READS`).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errors, expect, type Browser, type Page } from '@playwright/test';
import { connectionSign } from './connection-sign.js';
import { threadRows, THREAD_PROJECT } from './conversation-thread-rows.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './isolated-dashboard.js';
import { pollNeedsYouRoutes } from './needs-you-feeds.js';
import { pollStatusRoutes } from './page-status.js';
import { openSeededHome, PROJECT_KEY } from './project-home.js';

export type Mode = 'light' | 'dark';

export interface ThemePage {
  id: string;
  viewport: { width: number; height: number };
  /** Open the page with its seed and wait until it is complete. Call it through `openLookPage`. */
  open: (page: Page, baseUrl: string, mode: Mode) => Promise<void>;
  /** Parts of the page that depend on the machine and are not recorded. */
  skip?: string;
  /** The main area gets no level 1 heading, so `withLookPage` has none to wait for. */
  noMainHeading?: boolean;
}

/** The time every page shows. */
const NOW = Date.parse('2026-12-23T15:00:00.000Z');
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const MODEL = 'claude-opus-5-5';
const ROOT = '/home/dev/Projects/overdeck';
const PROJECT = { key: PROJECT_KEY, name: PROJECT_KEY, path: ROOT, linearTeam: 'PAN', issuePrefixes: ['PAN'] };

const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const realNow = Date.now;
let fixedNowRuns = 0;

/** The seeds of the other fixtures stamp their rows with `Date.now()`. Pages may open at the same time; the last one gives the clock back. */
async function atFixedNow(run: () => Promise<void>): Promise<void> {
  fixedNowRuns += 1;
  Date.now = () => NOW;
  try { await run(); } finally {
    fixedNowRuns -= 1;
    if (fixedNowRuns === 0) Date.now = realNow;
  }
}

/**
 * An isolated dashboard with an empty `HOME`, so no login or tool setting of this machine shows.
 * With `theme`, its config.yaml selects that theme, so a page gets it from the server as well.
 */
export async function startLookDashboard(theme?: string): Promise<IsolatedDashboard> {
  const home = mkdtempSync(join(tmpdir(), 'overdeck-look-home-'));
  const dashboard = await startIsolatedDashboard({ env: { HOME: home } });
  if (theme) {
    writeFileSync(join(dashboard.home, 'config.yaml'), `ui:\n  theme: ${theme}\n`);
    await expect.poll(async () => ((await (await fetch(`${dashboard.baseUrl}/api/settings`)).json()) as { ui?: { theme?: string } }).ui?.theme).toBe(theme);
  }
  return {
    ...dashboard,
    stop: async (opts) => {
      await dashboard.stop(opts);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const NO_RELAY = { configured: false, running: false, status: 'not_configured', message: 'Not configured' };
const HEALTHY = {
  version: 2, state: 'healthy', updatedAt: ago(0), nextPollMs: 15_000,
  host: { state: 'healthy', platform: 'linux', reasons: [], metrics: {
    cpuPercent: 12, loadAverage1m: 1, loadPerCore1m: 0.1, totalMemoryBytes: 64e9, usedMemoryBytes: 32e9, availableMemoryBytes: 32e9,
    memoryUsedPercent: 50, memoryPressureSomeAvg10: 0, memoryPressureFullAvg10: 0, memoryPressureFreePercent: null, swapTotalBytes: 0,
    swapUsedBytes: 0, swapUsedPercent: 0, swapActivityBytesPerMinute: 0, committedMemoryBytes: 0, commitLimitBytes: 0, virtualCommitmentPercent: 0,
  } },
  admission: { state: 'open', availableMemoryBytes: 32e9, admittedWorkAgentCount: 0, reasons: [] },
  agents: [], services: [], topConsumers: [],
  summary: {
    cpuPercent: 12, loadAverage1m: 1, loadPerCore1m: 0.1, totalMemoryBytes: 64e9, usedMemoryBytes: 32e9, availableMemoryBytes: 32e9,
    memoryUsedPercent: 50, swapTotalBytes: 0, swapUsedBytes: 0, swapUsedPercent: 0, committedMemoryBytes: 0, commitLimitBytes: 0,
    overcommitPercent: 0, agentCount: 0, workAgentCount: 0, planningAgentCount: 0, specialistSessionCount: 0, leakedSpecialistCount: 0,
    containerCount: 0, containerMemoryBytes: 0, overdeckMemoryBytes: 0, overdeckMemoryPercent: 0, smeeRelay: NO_RELAY,
  },
};
const NO_RECOVERY = {
  lostAt: null, cause: 'backend-restart', conversations: [], agents: [], idle: [], stopped: null, run: null, notListed: [],
  pressure: { band: 'ok', availableBytes: 32_000_000_000 },
};

/** Reads whose answer depends on the machine: its tools, logins, network, load or checkout. */
const HOST_READS: ReadonlyArray<readonly [path: string, json: unknown]> = [
  ['backend-restart-recovery', NO_RECOVERY],
  ['claude-code/status', { found: true, binaryPath: '/usr/bin/claude', version: '2.1.357', upgrade: null, requirements: [], outdated: false, checkedAt: ago(1) }],
  ['cliproxy/status', { running: true, pid: null, checkedAt: ago(1) }],
  ['deacon/pause', { paused: false }],
  ['deploy/staleness', null],
  ['harness-auto-update', { enabled: null, running: false, lastRunAt: null, nextRunAt: null, failures: [], failedUpdates: [] }],
  ['plan-usage/accounts/stranded', { signedIn: true, sessions: [], checkedAt: ago(1), discoveryAvailable: true }],
  ['prerequisites', { platform: 'linux', allRequiredFound: true, checks: [] }],
  ['settings/conversation-search/status', { enabled: false }],
  ['settings/openrouter/models', { models: [] }],
  ['sync-status', { needed: false, banner: false }],
  ['system/health', HEALTHY],
  ['tracker-status', { primary: 'github', configured: [] }],
  ['tts/control', { enabled: false, muted: false, volume: 1, mutedIssueCount: 0, speaking: false, daemon: { phase: 'stopped', pid: null } }],
  ['version', { version: '0.100.0', isDev: true, supervisorUrl: null }],
];

/** Answers a GET with `json`. A route added later for the same path wins. */
async function answer(page: Page, path: string, json: unknown): Promise<void> {
  await page.route(`**/api/${path}`, (route) => (route.request().method() === 'GET' ? route.fulfill({ json }) : route.fallback()));
}

/** Seeds the store, the mode and other local settings, and closes `/ws/rpc` so nothing replaces the seed. */
async function seedStore(page: Page, mode: Mode, snapshot: Record<string, unknown> = {}, local: Record<string, string> = {}): Promise<void> {
  const data = { sequence: 1, timestamp: ago(0), agents: [], specialists: [], derivedIssueStates: [], backendPanes: [], issues: [], ...snapshot };
  const entries = {
    'pan-snapshot-cache-v1': JSON.stringify({ data, timestamp: ago(0), issuesStripped: false }),
    'overdeck.ui.theme': mode,
    // 264 px with the menu: beside the Activity feed the pages keep the room they were recorded with (PAN-7480).
    'overdeck.ui.leftColumnWidth': '212',
    ...local,
  };
  await page.addInitScript((values) => {
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
  }, entries);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

/**
 * With `/ws/rpc` closed the top bar says "Updates delayed" 3 s after load, in the health dot's place,
 * and "Needs you" gets its number and color after 5 s (PAN-7795).
 */
async function delayedSign(page: Page): Promise<void> {
  await expect(connectionSign(page, 'delayed')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('flywheel-needs-you-indicator')).not.toHaveAccessibleName(/Still reading/, { timeout: 15_000 });
}

const CONVERSATION = {
  id: 7134, name: 'look-conversation', tmuxSession: 'conv-look-conversation', title: 'Theme look conversation', status: 'active',
  cwd: ROOT, issueId: null, createdAt: ago(30), endedAt: null, lastAttachedAt: ago(30), lastActivityAt: ago(1),
  sessionAlive: true, isFavorited: false, isWorking: true, harness: 'claude-code', model: MODEL, startedBy: 'operator',
};
/** An open turn: a pending command, one running and one finished subagent. */
const MESSAGES = {
  messages: [
    { id: 'u1', role: 'user', text: 'Check the colors of every page.', createdAt: ago(20) },
    { id: 'a1', role: 'assistant', text: 'The `--primary` token colors links, see [the guide](https://example.com/guide).', createdAt: ago(19), completedAt: ago(18) },
    { id: 'u2', role: 'user', text: 'Now run the checks.', createdAt: ago(3) },
  ],
  workLog: [{ id: 'toolu_look', createdAt: ago(2), label: 'Bash', tone: 'tool', toolTitle: 'Bash', detail: '{"command":"npm test"}' }],
  subagents: [
    { agentId: 'look-sub-1', agentType: 'Explore', description: 'Find the token uses', toolUseId: 'toolu_sub_1', spawnDepth: 1, status: 'running' },
    { agentId: 'look-sub-2', agentType: 'Plan', description: 'List the pages', toolUseId: 'toolu_sub_2', spawnDepth: 1, status: 'done' },
  ],
  streaming: true,
  window: { cursor: null, hasOlder: false, transcript: '1:7134' },
};

async function routeConversations(page: Page, rows: ReadonlyArray<Record<string, unknown>>, messages: unknown): Promise<void> {
  await answer(page, 'conversations', rows);
  await page.route('**/api/conversations/**', (route) => {
    const [id = '', read] = new URL(route.request().url()).pathname.split('/').slice(3).map(decodeURIComponent);
    if (id === 'pending-input') return route.fulfill({ json: [] });
    if (read === 'messages') return route.fulfill({ json: messages });
    if (read === 'diffs') return route.fulfill({ json: { summaries: [] } });
    const row = read ? undefined : rows.find((candidate) => String(candidate.id) === id || candidate.name === id);
    return row ? route.fulfill({ json: row }) : route.fulfill({ status: 404, json: { error: 'not found' } });
  });
}

/** The command deck with no issues, for the two conversation pages. */
async function routeEmptyDeck(page: Page, projects: unknown[]): Promise<void> {
  await answer(page, 'registered-projects', projects);
  await answer(page, 'issues/resource-allocated', []);
  await answer(page, 'pipeline/membership?*', { status: 'ok' });
}

const ISSUE = { id: 'PAN-101', title: 'One webhook-fed GitHub reader per machine', state: 'working' };

/** `openSeededHome`, then PAN-101 with sessions, tasks and history. */
async function openIssuePage(page: Page, baseUrl: string, mode: Mode, path: string, leftColumn: 'open' | 'collapsed'): Promise<void> {
  await openSeededHome(page, baseUrl, { theme: mode, needsYou: false, leftColumn, issues: [ISSUE], times: true });
  await page.addInitScript(() => localStorage.setItem('overdeck:ui-mode', 'advanced'));
  const session = (type: string, sessionId: string, role?: string) => ({
    type, role, sessionId, tmuxSession: sessionId, model: MODEL, harness: 'claude-code', startedAt: ago(40), duration: null, status: 'running', presence: 'active',
  });
  await answer(page, 'session-trees?*', { trees: [{ projectKey: PROJECT_KEY, features: [{
    issueId: ISSUE.id, title: ISSUE.title, sessions: [session('work', 'agent-pan-101'), session('review', 'agent-pan-101-review'), session('reviewer', 'agent-pan-101-review-security', 'security')],
  }] }] });
  const task = (id: string, title: string, status: string) => ({ id, title, status, labels: [], blockedBy: [], blocks: [], createdAt: ago(300) });
  await answer(page, `issues/${ISSUE.id}/tasks`, { issueId: ISSUE.id, workspacePath: ROOT, tasks: [
    task('one', 'Read the webhook once', 'running'), task('two', 'Write the reader', 'pending'), task('three', 'Plan the reader', 'completed'),
  ] });
  await answer(page, `workspaces/${ISSUE.id}/plan`, { xBRIEFInfo: { version: '0.8' }, plan: { id: 'pan-101', title: ISSUE.title, status: 'running', items: [
    { id: 'one', title: 'Read the webhook once', status: 'running' }, { id: 'two', title: 'Write the reader', status: 'pending' },
  ] } });
  const item = (id: string, minutes: number, stage: string, text: string) => ({ id, at: ago(minutes), kind: 'stage', stage, text, details: null, level: 'info', source: null, link: null });
  await answer(page, `issues/${ISSUE.id}/activity`, { issueId: ISSUE.id, title: ISSUE.title, trail: [], items: [
    item('i1', 5, 'working', 'Work started again'), item('i2', 30, 'in-review', 'Review started'), item('i3', 60, 'approved', 'The plan was approved'),
  ] });
  await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('drawer-tabs')).toBeVisible({ timeout: 30_000 });
  await delayedSign(page);
}

/** Four issues: one with a running agent, one whose agent stopped, one in review, one in the backlog. */
function boardSnapshot(): Record<string, unknown> {
  const issue = (number: number, title: string, state: string, status: string) => ({
    id: `PAN-${number}`, identifier: `PAN-${number}`, title, status, state, priority: 3, labels: [], source: 'github',
    url: `https://github.test/issues/${number}`, createdAt: ago(600 + number), updatedAt: ago(number),
  });
  const agent = (number: number, status: string) => ({
    id: `agent-pan-${number}`, issueId: `PAN-${number}`, role: 'work', status, model: MODEL, startedAt: ago(40), lastActivity: ago(1),
  });
  return {
    issues: [
      issue(201, 'Issue with a running agent', 'in_progress', 'In Progress'), issue(202, 'Issue in the backlog', 'todo', 'Todo'),
      issue(203, 'Issue in review', 'in_review', 'In Review'), issue(204, 'Issue whose agent stopped', 'in_progress', 'In Progress'),
    ],
    agents: [agent(201, 'running'), agent(204, 'stopped')],
    backendPanes: [{ id: 'agent-pan-204', agentId: 'agent-pan-204', issue: 'PAN-204', role: 'work', harness: 'claude-code', model: MODEL, state: 'exited' }],
    derivedIssueStates: [{ issueId: 'PAN-201', state: 'working' }, { issueId: 'PAN-203', state: 'in-review' }, { issueId: 'PAN-204', state: 'working' }],
    conversationSearchActivity: {
      active: true, kind: 'startup', filesScanned: 10, filesIndexed: 4, chunksIndexed: 40, currentFile: null, queued: 6, inFlight: 1,
      startedAt: ago(2), endedAt: null, lastError: null, lastErrorAt: null,
    },
  };
}

/** The Work board, with every exception chip of the top bar. */
async function openWorkBoard(page: Page, baseUrl: string, mode: Mode): Promise<void> {
  await seedStore(page, mode, boardSnapshot(), { 'overdeck:ui-mode': 'advanced', 'overdeck:bots-hint-seen': '1', 'overdeck.ui.sessionFeedSidebarOpen': 'false' });
  await answer(page, 'registered-projects', [PROJECT]);
  await answer(page, 'conversations', []);
  await answer(page, 'metrics/summary', { today: { totalCost: 12.5, agentCount: 3, activeCount: 1, stuckCount: 1, warningCount: 1 }, topSpenders: { agents: [], issues: [] } });
  await answer(page, 'deacon/pause', { paused: true });
  await answer(page, 'deploy/staleness', {
    status: 'stale', buildCommit: 'a'.repeat(40), originMainSha: 'b'.repeat(40), behindTotal: 3, behindBuildInputs: 2,
    originMainLastCommitAt: NOW, originMainLastBuildInputCommitAt: NOW, computedAt: NOW,
  });
  await answer(page, 'plan-usage/accounts/stranded', { signedIn: true, checkedAt: ago(1), discoveryAvailable: true, sessions: [{
    key: 'agent:agent-pan-201', kind: 'agent', label: 'PAN-201', issueId: 'PAN-201', conversationId: null, agentId: 'agent-pan-201',
    reason: 'refused', lastError: null, live: true,
  }] });
  await answer(page, 'backend-restart-recovery', { ...NO_RECOVERY, lostAt: ago(5), conversations: [{ name: 'stopped', title: 'Stopped conversation' }] });
  await page.goto(`${baseUrl}/work/board`, { waitUntil: 'domcontentloaded' });
  // The resume offer opens its dialog once.
  await page.getByRole('button', { name: 'Later', exact: true }).click({ timeout: 30_000 });
  await expect(page.getByTestId('issue-card-PAN-201')).toBeVisible({ timeout: 30_000 });
  await delayedSign(page);
}

export const THEME_PAGES: readonly ThemePage[] = [
  { id: 'project-home', viewport: DESKTOP, open: async (page, baseUrl, mode) => {
    await openSeededHome(page, baseUrl, { theme: mode, needsYou: true, leftColumn: 'open', activityFeed: 'open', times: true });
    await delayedSign(page);
  } },
  { id: 'conversations', viewport: DESKTOP, open: async (page, baseUrl, mode) => {
    await seedStore(page, mode, {}, { 'overdeck.ui.leftColumnConversationOrigin': 'all', 'overdeck:bots-hint-seen': '1' });
    await routeEmptyDeck(page, [THREAD_PROJECT]);
    await routeConversations(page, threadRows(), { ...MESSAGES, streaming: false, workLog: [], subagents: [] });
    await page.goto(`${baseUrl}/command-deck/__all-projects__`, { waitUntil: 'domcontentloaded' });
    await delayedSign(page);
    await page.locator('[data-conversation-name="exp3"]').getByTestId('conversation-title').click();
    await expect(page.locator('[class*="userMessageBubble"]').first()).toBeVisible({ timeout: 30_000 });
    // Off the row: a hovered row has another background and a card beside it.
    await page.mouse.move(700, 600);
    await expect(page.locator('[data-conversation-name="exp3"]:hover')).toHaveCount(0);
  } },
  { id: 'conversation', viewport: DESKTOP, open: async (page, baseUrl, mode) => {
    await seedStore(page, mode, {}, { 'overdeck.ui.agentsRailCollapsed': 'false', 'overdeck:bots-hint-seen': '1' });
    await routeEmptyDeck(page, [PROJECT]);
    await routeConversations(page, [CONVERSATION], MESSAGES);
    await page.goto(`${baseUrl}/conv/${CONVERSATION.id}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[class*="userMessageBubble"]').first()).toBeVisible({ timeout: 30_000 });
    await delayedSign(page);
  } },
  { id: 'issue-tab', viewport: DESKTOP, open: async (page, baseUrl, mode) => {
    await openIssuePage(page, baseUrl, mode, `/command-deck/${PROJECT_KEY}/${ISSUE.id}?tab=overview`, 'open');
    const tree = page.getByTestId('left-issues');
    // On a first visit the unfolded row names its agents in one line; a press shows them (PAN-8276).
    await tree.locator(`[data-component="feature-item"][data-issue-id="${ISSUE.id}"]`).getByTestId('feature-late').click();
    await tree.locator('[data-section="ReviewGroup"] [class*="sessionToggleButton"]').click();
    // "Full page" in the unfolded row also selects the working agent of the issue.
    await tree.locator(`[data-component="feature-item"][data-issue-id="${ISSUE.id}"]`).getByRole('button', { name: 'Full page', exact: true }).click();
    await expect(tree.locator('[class*="sessionNodeSelected"]')).toBeVisible();
    await page.getByTestId('drawer-tab-tasks').click();
    await expect(page.locator('[data-status-bucket="working"]')).toBeVisible();
    await page.mouse.move(700, 700);
  } },
  { id: 'issue-drawer', viewport: DESKTOP, open: (page, baseUrl, mode) => openIssuePage(page, baseUrl, mode, `/command-deck/overdeck?issue=${ISSUE.id}&tab=overview`, 'collapsed') },
  { id: 'work-board', viewport: DESKTOP, open: openWorkBoard },
  // Appearance and Model Routing, the first two sections, are looked at; every section below them
  // reports logins, tools or devices of the machine. The theme specimens show other themes.
  { id: 'settings', viewport: DESKTOP, skip: '[data-testid^="theme-specimen-"], #model-routing ~ *', open: async (page, baseUrl, mode) => {
    await seedStore(page, mode, {}, { 'overdeck:bots-hint-seen': '1' });
    await answer(page, 'conversations', []);
    await answer(page, 'registered-projects', [PROJECT]);
    await page.goto(`${baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('nav[aria-label="Settings sections"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/^Loading (workhorse|role) models/)).toHaveCount(0, { timeout: 30_000 });
    await delayedSign(page);
  } },
  { id: 'narrow', viewport: PHONE, open: async (page, baseUrl, mode) => {
    await openSeededHome(page, baseUrl, { theme: mode, needsYou: true, times: true });
    await delayedSign(page);
  } },
  // Its heading is in the header above the main area.
  { id: 'phone', viewport: PHONE, noMainHeading: true, open: async (page, baseUrl, mode) => {
    await seedStore(page, mode, {}, { 'overdeck.appearance': mode });
    await page.addInitScript(() => sessionStorage.setItem('overdeck.logoSting.played', '1'));
    await answer(page, 'registered-projects', []);
    await answer(page, 'conversations', [CONVERSATION]);
    await answer(page, 'conversations/pending-input', [{
      name: 'look-ask', title: 'Ship the phone shell', issueId: null, harness: 'claude-code', pendingInputKinds: ['askUserQuestion'],
      pendingAskUserQuestion: { toolUseId: 'tu-look', askedAt: ago(20), questions: [{ question: 'Ship the phone shell now?', options: [{ label: 'Ship it' }, { label: 'Hold' }] }] },
    }]);
    await page.goto(`${baseUrl}/m`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Ship the phone shell').first()).toBeVisible({ timeout: 30_000 });
  } },
  { id: 'phone-home', viewport: PHONE, open: async (page, baseUrl, mode) => {
    await seedStore(page, mode, {}, { 'overdeck.appearance': mode });
    await page.addInitScript(() => sessionStorage.setItem('overdeck.logoSting.played', '1'));
    await answer(page, 'registered-projects', [PROJECT]);
    await answer(page, 'conversations', [CONVERSATION]);
    await answer(page, 'conversations/pending-input', []);
    await page.goto(`${baseUrl}/m?tab=home`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('list', { name: 'Recent chats' })).toBeVisible({ timeout: 30_000 });
  } },
];

/** Three issues: one ready to merge, one planned, and one being built. */
async function openSimple(page: Page, baseUrl: string, mode: Mode, path: string, marker: string): Promise<void> {
  const issue = (number: number, title: string) => ({
    id: `PAN-${number}`, identifier: `PAN-${number}`, title, status: 'Todo', state: 'todo', priority: 3, labels: [], source: 'github',
    url: `https://github.test/issues/${number}`, createdAt: ago(600), updatedAt: ago(number - 300),
  });
  const pr = { number: 7301, url: 'https://github.test/pull/7301', state: 'open', reviewState: 'approved', checks: 'green', mergeable: true };
  await seedStore(page, mode, {
    issues: [issue(301, 'Issue that is ready to merge'), issue(302, 'Issue with a finished plan'), issue(303, 'Issue with a running agent')],
    derivedIssueStates: [{ issueId: 'PAN-301', state: 'ready', pr }, { issueId: 'PAN-302', state: 'planned' }, { issueId: 'PAN-303', state: 'working' }],
    agents: [{ id: 'agent-pan-303', issueId: 'PAN-303', role: 'work', status: 'running', model: MODEL, startedAt: ago(40), lastActivity: ago(1) }],
  }, { 'overdeck:ui-mode': 'simple', 'overdeck:bots-hint-seen': '1', 'overdeck.ui.sessionFeedSidebarOpen': 'false' });
  await answer(page, 'registered-projects', [PROJECT]);
  await answer(page, 'conversations', []);
  await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator(marker).first()).toBeVisible({ timeout: 30_000 });
  await delayedSign(page);
}

/** The button at the top of an issue. Its place without a button is no button. */
const BAND_BUTTON = '[data-testid="issue-top-band"] button';

/** Home as a fresh browser profile shows it, and the address of an issue. Not in the recorded baseline, which has the ten pages above. */
export const SIMPLE_PAGES: readonly ThemePage[] = [
  { id: 'simple-home', viewport: DESKTOP, open: (page, baseUrl, mode) => openSimple(page, baseUrl, mode, '/', '[data-component="home-page"]') },
  { id: 'issue-ready', viewport: DESKTOP, open: (page, baseUrl, mode) => openSimple(page, baseUrl, mode, '/issues/PAN-301', BAND_BUTTON) },
  { id: 'issue-planned', viewport: DESKTOP, open: (page, baseUrl, mode) => openSimple(page, baseUrl, mode, '/issues/PAN-302', BAND_BUTTON) },
];

export interface Probe { page: string; name: string; selector: string }

const on = (page: string, probes: Record<string, string>): Probe[] => Object.entries(probes).map(([name, selector]) => ({ page, name, selector }));
const PANES = '[data-testid="pane-strip"]';
/** The box that has the look of a pane tab, by whether its tab is chosen. */
const paneTab = (selected: boolean) => `${PANES} [data-tab-type]:has(> [role="tab"][aria-selected="${selected}"])`;
const AGENTS_RAIL = 'aside[aria-label="Conversation agents"]';

/**
 * Elements a theme spec must find; one that matches nothing fails it. Most have no test id. Select
 * by test id, role, state or CSS-module name, never by a color class: those are what PAN-7134 changes.
 */
export const REQUIRED_PROBES: readonly Probe[] = [
  ...on('project-home', {
    'top bar': '[data-testid="topbar"]',
    'top bar search box': '[data-testid="topbar-search"]',
    'top bar search keycap': '[data-testid="topbar-search"] kbd',
    'top bar brand mark': '[data-testid="topbar-brand"] svg',
    'top bar brand name': '[data-testid="topbar-brand"] > span',
    'top bar crumb project': '[data-testid="topbar-crumb"] > span:first-child',
    'top bar crumb pane': '[data-testid="topbar-crumb"] > span:last-child',
    'agents menu trigger': '[data-testid="agents-menu-trigger"]',
    'agents menu dot': '[data-testid="agents-menu-dot"]',
    'needs-you trigger': '[data-testid="flywheel-needs-you-indicator"]',
    'needs-you dot': '[data-testid="needs-you-dot"]',
    'low-cost pill': '[data-testid="low-cost-mode-pill"]',
    'health trigger': '[data-testid="system-health-pill"]',
    'connection sign': '[data-testid="system-health-pill"] svg',
    'connection words': '[data-testid="topbar-signal-slot"] button',
    // At this width the connection words cover the rate (PAN-7212), so only a probe still reads its look.
    'token rate graph': '[data-testid="token-rate-graph"]',
    'token rate': '[data-testid="token-rate-value"]',
    'speech menu trigger': '[data-testid="topbar-tts-menu"]',
    'theme toggle': '[data-testid="topbar-theme"]',
    'activity feed toggle, open': '[data-testid="topbar-activity-feed"][aria-pressed="true"]',
    'left column': '[data-testid="left-column"]',
    'active left-nav row': '[data-testid="left-nav"] button[aria-current="page"]',
    'inactive left-nav row': '[data-testid="sidebar-flywheel"]:not([aria-current])',
    'pane tab bar': PANES,
    'active pane tab': paneTab(true),
    'project Home title': '[data-testid="project-home"] h2[class*="_title_"].display-lg',
  }),
  ...on('conversations', {
    'selected conversation row': '[data-conversation-name="exp3"]',
    'selected conversation title': '[data-conversation-name="exp3"] [data-testid="conversation-title"]',
    'unselected conversation row': '[data-conversation-name="exp2"]',
    'conversation header spinner': '[class*="spinnerIcon"]',
  }),
  ...on('conversation', {
    'selected conversation row': '[data-conversation-name="look-conversation"]',
    'active pane tab': paneTab(true),
    'inactive pane tab': paneTab(false),
    'user message bubble': '[class*="userMessageBubble"]',
    'conversation header tool icon': '[class*="pulseIcon"]',
    'selected agents-rail row': `${AGENTS_RAIL} button[aria-current="true"]`,
    'running agents-rail dot': `${AGENTS_RAIL} [aria-label="running"] > span:last-child`,
    'running agents-rail halo': `${AGENTS_RAIL} [aria-label="running"] > span:first-child:not(:last-child)`,
    'activity feed toggle': '[data-testid="topbar-activity-feed"]',
  }),
  ...on('issue-tab', {
    'selected issue row': '[data-testid="left-issues"] [class*="featureItemWrapperSelected"]',
    'selected agent row': '[data-testid="left-issues"] [class*="sessionNodeSelected"]',
    'working reviewer icon': '[data-testid="left-issues"] [class*="sessionChildList"] [class*="sessionDotSlot"] svg',
    'working task': '[data-status-bucket="working"]',
    'working task icon': '[data-status-bucket="working"] svg',
    'activity feed toggle, closed': '[data-testid="topbar-activity-feed"][aria-pressed="false"]',
  }),
  ...on('issue-drawer', { 'work entry in the activity rail': '[data-testid="drawer-activity-dot-work"]' }),
  ...on('work-board', {
    'resume offer': '[data-testid="topbar-resume-offer"]',
    'resume offer dot': '[data-testid="topbar-resume-offer-dot"]',
    'frozen chip': '[data-testid="topbar-exception-chips"] button[title*="frozen"]',
    'frozen chip mark': '[data-testid="topbar-exception-chips"] button[title*="frozen"] > span:last-child',
    'stopped agents pill': '[data-testid="stopped-agents-pill"]',
    'old account chip': '[data-testid="claude-account-chip"]',
    'stale build chip': '[data-testid="stale-build-chip"]',
    'search indexing chip': '[data-testid="conversation-search-indexing-indicator"]',
    'running issue card': '[data-testid="issue-card-PAN-201"]',
    'running issue card accent': '[data-testid="issue-card-PAN-201"] > div:first-child',
    'Work column': '[data-testid="kanban-column-building"] > div:first-child',
    'active agents value': '[class*="tabular-nums"]:text-is("1 / 3")',
    'active agents dot': 'span:has(+ [class*="tabular-nums"]:text-is("1 / 3"))',
  }),
  ...on('settings', {
    'active footer button': '[data-testid="left-column-footer"] button[aria-current="page"]',
    'inactive footer button': '[data-testid="sidebar-bots"]',
    'active Settings nav button': 'nav[aria-label="Settings sections"] button[aria-current="true"]',
    'inactive Settings nav button': 'nav[aria-label="Settings sections"] button:not([aria-current])',
  }),
  ...on('narrow', {
    'top bar': '[data-testid="topbar"]',
    'open navigation': '[data-testid="topbar-open-navigation"]',
    'project Home title': '[data-testid="project-home"] h2[class*="_title_"].display-lg',
  }),
  ...on('phone', { 'phone header': '[data-component="mobile-app"] header' }),
  // The lockup and the Settings button stand on Home (PAN-7945).
  ...on('phone-home', {
    'phone header': '[data-component="mobile-app"] header',
    'phone header lockup ring': 'header [data-component="overdeck-lockup"] circle:nth-of-type(1)',
    'phone header lockup hub': 'header [data-component="overdeck-lockup"] circle:nth-of-type(2)',
    'phone header lockup satellite': 'header [data-component="overdeck-lockup"] circle:nth-of-type(3)',
    'phone header wordmark': 'header [data-component="overdeck-lockup"] > span',
    'phone header button': '[data-component="mobile-app"] header button',
  }),
];

/**
 * Sites PAN-7134 edits that no seed above renders. Their look rests on each new token being equal
 * to the token it replaces, which `pan-7134-theme-parity.spec.ts` checks.
 */
export const UNPROBED: ReadonlyArray<{ file: string; site: string; reason: string }> = [
  { file: 'components/primitives/IssueCard.tsx', site: 'selected card', reason: 'The Board passes selectedIssue={null}, so no page draws one.' },
  { file: 'components/KanbanBoard/cards/KanbanCards.tsx', site: 'running dots', reason: 'Only the grouped lists and tracker hierarchies draw them; the Board page shows columns.' },
  { file: 'components/CommandDeck/RoundCard.tsx', site: 'running verdict', reason: 'Needs recorded review rounds of an agent.' },
  { file: 'components/CommandDeck/SessionView/ReviewSummary.tsx', site: 'running reviewers', reason: 'Needs recorded review rounds of an agent.' },
  { file: 'components/CommandDeck/SessionView/IssueHeader.tsx', site: 'running stage and progress', reason: 'No page mounts it.' },
  { file: 'components/CommandDeck/ZoneCOverviewTabs/PrDiffTab.tsx', site: 'running check', reason: 'Needs a pull request with running checks.' },
  { file: 'components/CommandDeck/RoleBadge.tsx', site: 'work role', reason: 'Only the session strip (ZoneB) draws it.' },
  { file: 'components/CommandDeck/LiveCounter.tsx', site: 'big jump', reason: 'Shown for 600 ms after a value jumps.' },
  { file: 'components/CommandDeck/ActivityView/index.tsx', site: 'In Progress badge and bar', reason: 'Needs a Rally feature.' },
  { file: 'components/chat/SubagentTranscript.tsx', site: 'loading spinner', reason: 'Shown only while a transcript loads.' },
  { file: 'components/chat/messagesTimeline/messageRows.tsx', site: 'pending message spinner', reason: 'Shown only while a message is being sent.' },
  { file: 'components/chat/messagesTimeline/dividers.tsx', site: 'running round', reason: 'Needs recorded review rounds of an agent.' },
  { file: 'components/CommandDeck/styles/command-deck.module.css', site: 'active fork step', reason: 'Shown only while a conversation is forked.' },
  { file: 'components/ResourceCard.tsx', site: 'running agent dot', reason: 'The Resources page is not one of the ten pages.' },
  { file: 'components/drawer/DrawerSecondaryPanels.tsx', site: 'work entry', reason: 'On the Activity tab; the Overview tab draws the same entries in the rail.' },
  { file: 'components/mobile/MobileConversations.tsx', site: 'conversation header', reason: 'The phone pages show Needs you and Home.' },
  { file: 'components/tts/TtsControl.tsx', site: 'mute button', reason: 'Shown only while speech is on; the seed has it off.' },
];

/**
 * Sets the theme and mode on `<html>`, as the app does, and waits for the theme's font. Until it is loaded the
 * page is drawn in a font of the machine, and a wider one makes the top bar hide buttons (`barFit.ts`).
 */
export async function setLook(page: Page, theme: string, dark: boolean): Promise<void> {
  await page.evaluate(async ([name, isDark]) => {
    document.documentElement.dataset.theme = name;
    document.documentElement.classList.toggle('dark', isDark);
    document.body.getBoundingClientRect(); // the layout asks for the font
    if (![...document.fonts].some(({ status }) => status === 'loading')) return;
    await document.fonts.ready;
    await new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); });
  }, [theme, dark] as const);
}

/** Without this a color read just after `setLook` is one frame of a transition. A reload takes it away. */
export async function stopMotion(page: Page): Promise<void> {
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; }' });
}

/**
 * A part that is loaded late gets its heading after `open` is done, so a page that is read once is
 * read too early. Waits for the first level 1 heading of the main area. A page that gets none in
 * `timeout` ms goes on, and the check that reads it says what is missing (PAN-8550).
 */
export async function waitForMainHeading(page: Page, timeout = 15_000): Promise<void> {
  try {
    await page.getByRole('main').getByRole('heading', { level: 1 }).first().waitFor({ timeout });
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
  }
}

/** Opens one theme page in its own context with the clock fixed and nothing moving, and closes it after `run`. */
export async function withLookPage(browser: Browser, baseUrl: string, themePage: ThemePage, mode: Mode, run: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ viewport: themePage.viewport, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(NOW);
    // The combined answers of the real server would replace these.
    await pollStatusRoutes(page);
    await pollNeedsYouRoutes(page);
    for (const [path, json] of HOST_READS) await answer(page, path, json);
    await atFixedNow(() => themePage.open(page, baseUrl, mode));
    if (!themePage.noMainHeading) await waitForMainHeading(page);
    await stopMotion(page);
    await page.evaluate(() => document.fonts.ready);
    await run(page);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  } finally {
    await context.close();
  }
}
