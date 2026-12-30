/**
 * PAN-8031: the panel of God View, the issue block of the Agents page and the buttons of an unfolded row are gone. Here
 * each of their functions is pressed at its new place, in a wide and a narrow window, in light and dark, for an issue with
 * a title of 120 characters and an open question. Each action sends its request once, no frame scrolls sideways, and a part
 * that is not on the screen at first is reached by a scroll that `reach` names.
 *
 * On an isolated dashboard with the seed of PAN-8027, in the browser context of the test. Every write is answered here, so
 * no press starts, stops, merges or deletes anything. `npm run build` first. With PAN_8031_WRITE=1 the pictures go to
 * docs/screenshots/pan-8031/.
 */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { findOrb, pressOrb, pressOrbBehindDrawer } from './fixtures/god-view.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedIssuePlaces, titleOf, usageHome } from './fixtures/issue-places.js';
import { freePickupRoute, minutesAgo, type SeededIssue } from './fixtures/simple-issue.js';

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8031');
const LONG = 'Remember the last open project of every window, also after a restart of the computer and after a new name of the project';
const APP = 'https://feature-pan-101.overdeck.localhost';
const PR = { url: 'https://github.com/acme/overdeck/pull/901', number: 901, state: 'open', reviewState: 'none', checks: 'green', mergeable: true };
const question = () => ({
  toolUseId: 'tu-1', askedAt: minutesAgo(3),
  questions: [{ question: 'Which project should open first?', context: 'Both are open now.', options: [{ label: 'The last one', description: 'As it was before.' }, { label: 'The first in the list', description: 'As it is today.' }] }],
});

const issue = (over: Partial<SeededIssue>): SeededIssue => ({ id: 'PAN-101', title: LONG, issue: { state: 'in_progress', status: 'In Progress', hasPlan: true }, ...over });
/** An agent works, it has asked something, and the pull request is open. Made for each test: the file is loaded minutes before the last one, and the ages are shown. */
const asking = () => issue({
  agents: [{ id: 'agent-pan-101', hasPendingQuestion: true, pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: question(), lastActivity: minutesAgo(4) }],
  derived: { state: 'working', agentLive: true, attention: 'needs-you', pr: PR, branch: { name: 'feature/pan-101', pushed: true, aheadOfMain: 2 } } as SeededIssue['derived'],
});

type Look = { width: 1440 | 390; theme: 'light' | 'dark' };
const LOOKS: Look[] = [{ width: 1440, theme: 'light' }, { width: 1440, theme: 'dark' }, { width: 390, theme: 'light' }, { width: 390, theme: 'dark' }];

let dashboard: IsolatedDashboard;
let usage: ReturnType<typeof usageHome>;
test.setTimeout(100_000);
// One dashboard for each worker; the tests share nothing.
test.describe.configure({ mode: 'parallel' });
// A HOME of its own: the spending of this machine must not get into a picture.
test.beforeAll(async () => {
  usage = usageHome();
  dashboard = await startIsolatedDashboard({ env: usage.env });
});
test.afterAll(async () => {
  await dashboard?.stop();
  if (usage) rmSync(usage.scratch, { recursive: true, force: true });
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const stack = (running: boolean, over: object = {}) => ({
  exists: true, issueId: 'PAN-101', path: '/home/dev/overdeck/workspaces/feature-pan-101', frontendUrl: APP, apiUrl: `${APP}/api`, hasDocker: true,
  containers: { 'feature-pan-101-api-1': { running, uptime: running ? '2m' : null, health: running ? 'healthy' : null }, 'feature-pan-101-web-1': { running, uptime: running ? '2m' : null, health: running ? 'healthy' : null } },
  stackHealth: { healthy: running, reasons: [], lastObserved: minutesAgo(1) }, ...over,
});
const git = () => ({
  branch: 'feature/pan-101', detached: false, dirtyFiles: 0, ahead: 0, behind: 0, hasUpstream: true, upstreamRef: 'origin/feature/pan-101', recentRemoteCommits: [], fetchedAt: Date.now() - 120_000,
  fetchFailed: false, target: { branch: 'main', behind: 3 },
});
const batches = [{ generations: [{ name: 'batch-7', status: 'testing', members: [{ issueId: 'PAN-103', mergeOrder: 1 }, { issueId: 'PAN-101', mergeOrder: 2 }] }] }];

interface Sent { url: string; body: unknown }
interface Scene { issues?: SeededIssue[]; workspace?: { now: object }; leftColumn?: boolean }

/** Opens `address`. `sent` has each write; a write is answered here and never reaches the server. */
async function open(page: Page, address: string, { width, theme }: Look, { issues = [asking()], workspace = { now: stack(true) }, leftColumn = false }: Scene = {}): Promise<{ sent: Sent[]; answer: { now: (route: Route) => unknown } }> {
  // The ages on the page stand still, so a slow run cannot turn "4m ago" into "5m ago" (PAN-8096). The half minute keeps an
  // age that is made a moment after this line at its whole number. Timers and frames run on.
  await page.clock.setFixedTime(Date.now() + 30_000);
  await seedIssuePlaces(page, { theme, issues, leftColumn });
  await freePickupRoute(page);
  const files = [{ path: 'src/lib/projects/last-open.ts', additions: 24, deletions: 3 }, { path: 'src/lib/projects/last-open.test.ts', additions: 31, deletions: 0 }];
  const pr = { number: 901, title: titleOf('PAN-101'), url: 'https://github.com/acme/overdeck/pull/901', state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'feature/pan-101', author: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), reviewDecision: null, reviewRequests: [], statusCheckRollup: [], additions: 55, deletions: 3, files };
  await page.route('**/api/issues/PAN-101/pr', (route) => route.fulfill({ json: { issueId: 'PAN-101', pr } }));
  await page.route('**/api/issues/PAN-101/pr/details', (route) => route.fulfill({ json: { issueId: 'PAN-101', diff: '' } }));
  const sent: Sent[] = [];
  const answer = { now: (route: Route): unknown => route.fulfill({ json: { success: true } }) };
  await page.route(/\/api\/(agents|issues|workspaces)\b/, (route) => {
    if (route.request().method() === 'GET') return route.fallback();
    sent.push({ url: `${route.request().method()} ${new URL(route.request().url()).pathname}`, body: route.request().postDataJSON() });
    return answer.now(route);
  });
  const answers: Array<[string | RegExp, () => unknown]> = [
    [/\/api\/workspaces\/PAN-101$/, () => workspace.now],
    ['**/api/workspaces/PAN-101/stack-logs', () => ({ logs: 'api is ready' })],
    ['**/api/workspaces/PAN-101/state-dir', () => ({ path: '/home/dev/state' })],
    ['**/api/workspace-registry/ws-pan-101/git*', () => ({ git: git() })],
    ['**/api/merge-train/generations*', () => batches],
    [/\/api\/workspace-registry\/ws-pan-101$/, () => ({
      id: 'ws-pan-101', projectId: 'overdeck', kind: 'issue', name: 'feature-pan-101', path: '/home/dev/overdeck/workspaces/feature-pan-101', issueId: 'PAN-101', layoutConfig: null, title: LONG, isFavorite: false,
      isGitRepository: true, runCommand: null, runCommandDefault: null, runCommandOptions: [], openInEditorConfigured: true,
    })],
    [/\/api\/issues\/PAN-101\/members$/, () => ({ issueId: 'PAN-101', home: 'overdeck', landedCount: 0, requiredCount: 1, blockers: [], members: [] })],
    ['**/api/command-deck/activity/PAN-101*', () => ({ sections: [{ type: 'work', sessionId: 'agent-pan-101', model: 'claude-opus-5-6', status: 'running', startedAt: minutesAgo(40) }] })],
    ['**/api/issues/PAN-101/activity*', () => ({ issueId: 'PAN-101', title: null, trail: [], items: [{ id: 'e1', at: minutesAgo(9), kind: 'activity', stage: null, text: 'Work started on the list', details: null, level: 'info', source: 'work', link: null }] })],
    ['**/api/agents/agent-pan-101/conversation*', () => ({ messages: [{ id: 'm1', role: 'assistant', text: 'The list opens again.', createdAt: minutesAgo(4) }], workLog: [], streaming: false })],
    ['**/api/agents/*/has-session*', () => ({ lifecycle: { canResumeSession: true } })],
    ['**/api/metrics/summary', () => ({ today: { totalCost: 0, agentCount: 1, activeCount: 1, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } })],
  ];
  for (const [url, json] of answers) await page.route(url, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: json() }) : route.fallback()));
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  await page.goto(`${dashboard.baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
  return { sent, answer };
}

const drawer = (page: Page) => page.getByTestId('issue-drawer');
const drawerAt = (tab: string) => `/work/board?issue=PAN-101&tab=${tab}`;
const band = (page: Page) => page.getByTestId('issue-top-band');

/** What is on the screen before any scroll; `'scroll'` is the step for a part below the edge. */
async function reach(part: Locator, how: 'on screen' | 'scroll'): Promise<void> {
  await expect(part).toBeVisible({ timeout: 30_000 });
  if (how === 'scroll') await part.scrollIntoViewIfNeeded();
  await expect(part).toBeInViewport({ ratio: 0.9 });
}

/** Each border of the part has the colour of its class: one without CSS falls back to this near-white (PAN-6328). */
async function bordersHaveColour(part: Locator): Promise<void> {
  const fallback = await part.evaluate((element) => [element, ...element.querySelectorAll('*')]
    .filter((one) => { const style = getComputedStyle(one); return parseFloat(style.borderTopWidth) > 0 && style.borderTopColor === 'rgb(229, 231, 235)'; })
    .map((one) => one.className));
  expect(fallback).toEqual([]);
}

/** Nothing in the frame is wider than the frame. */
async function fits(frame: Locator): Promise<void> {
  expect(await frame.evaluate((element) => [document.documentElement, element, ...element.querySelectorAll('*')]
    .filter((node) => node.scrollWidth > node.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(node).overflowX) && !node.matches('pre, pre *, [role="tablist"]'))
    .map((node) => `${node.tagName} ${node.getAttribute('data-testid') ?? node.className}`))).toEqual([]);
  // The drawer slides in from the right.
  await expect.poll(() => frame.evaluate((element) => { const { left, right } = element.getBoundingClientRect(); return left >= 0 && right <= window.innerWidth + 1; })).toBe(true);
}

/** `whole` is a part to show from its first to its last line, in a window as high as that needs. */
async function picture(page: Page, name: string, { width, theme }: Look, whole?: Locator): Promise<void> {
  if (process.env.PAN_8031_WRITE !== '1') return;
  const size = page.viewportSize()!;
  if (whole) {
    await page.setViewportSize({ width, height: 1500 });
    await whole.scrollIntoViewIfNeeded();
  }
  await page.screenshot({ path: path.join(PICTURES, `${name}-${width}-${theme}.png`), animations: 'disabled' });
  await page.setViewportSize(size);
}

for (const look of LOOKS) {
  const at = `${look.width} px, ${look.theme}`;

  test(`Test stack, stopped, at ${at}: the app and the stack start, and the wait is shown without a reload`, async ({ page }) => {
    const workspace = { now: stack(false) as object };
    const { sent, answer } = await open(page, drawerAt('overview'), look, { workspace });
    const part = drawer(page).getByTestId('drawer-details-test-stack');
    await expect(band(page).getByText('Which project should open first?')).toBeVisible({ timeout: 30_000 });
    await reach(part.getByRole('heading', { name: 'Test stack' }), 'scroll');
    await expect(part.getByRole('link')).toHaveCount(0);
    await fits(drawer(page));
    await bordersHaveColour(part);
    await picture(page, 'test-stack-stopped', look, part);

    const [app] = await Promise.all([page.waitForEvent('popup'), part.getByTestId('uat-panel-start-app').click()]);
    await app.close();
    await expect.poll(() => sent).toEqual([{ url: 'POST /api/workspaces/PAN-101/wake', body: {} }]);
    await expect(part.getByTestId('uat-panel-action-start')).toBeEnabled();

    answer.now = (route) => {
      workspace.now = stack(false, { pendingOperation: { type: 'start', status: 'running', startedAt: minutesAgo(0) } });
      return route.fulfill({ json: { success: true } });
    };
    await part.getByTestId('uat-panel-action-start').click();
    await expect.poll(() => sent.map(({ url }) => url)).toEqual(['POST /api/workspaces/PAN-101/wake', 'POST /api/workspaces/PAN-101/stack/start']);
    await expect(part).toHaveAttribute('aria-busy', 'true');
    await expect(part.getByRole('button').first()).toBeDisabled();
    await picture(page, 'test-stack-starts', look, part);
  });

  test(`Test stack, running, at ${at}: each action sends its request once`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: dashboard.baseUrl });
    const { sent, answer } = await open(page, drawerAt('overview'), look);
    const part = drawer(page).getByTestId('drawer-details-test-stack');
    await reach(part.getByRole('heading', { name: 'Test stack' }), 'scroll');
    await expect(part.getByRole('link', { name: APP.replace('https://', '') })).toHaveAttribute('href', APP);
    await expect(part.getByRole('link', { name: 'API' })).toHaveAttribute('href', `${APP}/api`);
    await fits(drawer(page));
    await bordersHaveColour(part);
    await picture(page, 'test-stack', look, part);
    const press = async (id: string) => {
      await expect(part.getByTestId(`uat-panel-action-${id}`)).toBeEnabled();
      await reach(part.getByTestId(`uat-panel-action-${id}`), 'scroll');
      await part.getByTestId(`uat-panel-action-${id}`).click();
      await expect(part).toHaveAttribute('aria-busy', 'false');
    };
    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    for (const [id, text] of [['logs', 'api is ready'], ['open-state-dir', '/home/dev/state'], ['copy-stack-name', 'feature-pan-101']] as const) {
      await press(id);
      await expect.poll(copied).toBe(text);
    }
    expect(sent).toEqual([]);
    const wanted: string[] = [];
    for (const [id, url] of [['restart', 'stack/restart'], ['rebuild', 'rebuild-stack'], ['stop', 'stack/stop']] as const) {
      await press(id);
      wanted.push(`POST /api/workspaces/PAN-101/${url}`);
      expect(sent.map((one) => one.url)).toEqual(wanted);
    }
    // Refused, "Remove workspace" sends nothing.
    let question = '';
    page.once('dialog', (dialog) => { question = dialog.message(); void dialog.dismiss(); });
    await press('reap');
    expect(sent).toHaveLength(3);
    expect(question).toContain('/home/dev/overdeck/workspaces/feature-pan-101 and its containers are deleted');
    expect(question).toContain('Running now: Work agent.');
    // Accepted, and the server finds unsaved work (PAN-8085): its whole text stays on the screen until it is closed.
    const refusal = 'Kept the workspace: uncommitted changes in /home/dev/overdeck/workspaces/feature-pan-101: src/lib/projects/last-open.ts. '
      + 'No agent was stopped and nothing was deleted. Commit and push the work, or ask the agent to do it. Move or delete the files you do not need. '
      + 'Then choose Remove workspace again. To delete the folder with everything in it, stop the agents and run `pan workspace destroy PAN-101`; that also deletes the local branch.';
    answer.now = (route) => route.fulfill({ status: 409, json: { error: refusal } });
    page.once('dialog', (dialog) => void dialog.accept());
    await press('reap');
    expect(sent.map((one) => one.url)).toEqual([...wanted, 'POST /api/workspaces/PAN-101/reap']);
    const refused = page.locator('[data-sonner-toast]').filter({ hasText: 'The workspace of PAN-101 was not removed' });
    await expect(refused).toContainText('src/lib/projects/last-open.ts');
    await expect(refused).toBeInViewport({ ratio: 1 });
    await fits(refused);
    // A long path breaks into lines: no part of the text runs out of the toast.
    expect(await refused.evaluate((toast) => [...toast.querySelectorAll('[data-title], [data-description]')].filter((node) => node.scrollWidth > node.clientWidth + 1).length)).toBe(0);
    await picture(page, 'test-stack-not-removed', look);
    await refused.getByRole('button', { name: 'Close toast' }).click();
    await expect(refused).toHaveCount(0);
  });

  test(`Changes, Conversation and the header at ${at}`, async ({ page }) => {
    await open(page, drawerAt('changes'), look);
    const facts = drawer(page).getByTestId('issue-merge-facts');
    await reach(facts, look.width === 390 ? 'scroll' : 'on screen');
    for (const text of ['Mergeable', '#901', 'feature/pan-101', 'Pushed', '2 commits ahead', '3 commits behind main', 'In merge batch batch-7, 2 of 2']) await expect(facts).toContainText(text);
    await expect(facts.getByRole('link', { name: '#901' })).toHaveAttribute('href', PR.url);
    await fits(drawer(page));
    await picture(page, 'changes', look);
    await drawer(page).getByRole('button', { name: 'Checks', exact: true }).or(drawer(page).getByRole('tab', { name: 'Checks', exact: true })).first().click();
    await expect(page).toHaveURL(/tab=checks/);
    await expect(facts).toBeVisible();

    const tab = async (id: string) => { await drawer(page).getByTestId(`drawer-tab-${id}`).click(); };
    await tab('session');
    const meta = drawer(page).getByTestId('drawer-agent-meta');
    await reach(meta, look.width === 390 ? 'scroll' : 'on screen');
    await expect(meta.getByTestId('drawer-agent-active')).toHaveText('active 4m ago');
    await expect(drawer(page).getByTestId('drawer-tab-panel-conversation')).toContainText(/opus/i);
    await expect(drawer(page).getByText('The list opens again.')).toBeVisible();
    await fits(drawer(page));
    await picture(page, 'conversation', look);

    await tab('activity');
    await expect(drawer(page).getByText('Work started on the list')).toBeVisible();
    await tab('overview');
    await expect(drawer(page).getByTestId('drawer-details-pipeline')).toContainText(/opus/i);
    await expect(drawer(page).getByTestId('drawer-details-ship')).toBeVisible();
    await expect(drawer(page).getByTestId('drawer-details-workspace')).toBeVisible();

    await reach(drawer(page).getByTestId('header-tracker-link'), 'scroll');
    const [tracker] = await Promise.all([page.waitForEvent('popup'), drawer(page).getByTestId('header-tracker-link').click()]);
    await tracker.close();
    await drawer(page).getByRole('button', { name: 'Close issue drawer' }).click();
    await expect(drawer(page)).toHaveCount(0);
    await page.goto(`${dashboard.baseUrl}${drawerAt('changes')}`, { waitUntil: 'domcontentloaded' });
    await drawer(page).getByRole('button', { name: 'Full page' }).click({ timeout: 30_000 });
    await expect(page).toHaveURL(/\/command-deck\/overdeck\/PAN-101/);
    await expect(drawer(page)).toHaveCount(0);
    await page.getByTestId('drawer-tab-changes').click();
    await expect(page.getByTestId('issue-merge-facts')).toContainText('3 commits behind main');
    await page.getByTestId('drawer-tab-folder').click();
    await expect(page.getByTestId('folder-tab')).toContainText('3 commits behind main');
  });

  test(`Start, Merge, Resume and Delete workspace at ${at}: each sends its request once`, async ({ page }) => {
    const stopped = [{ id: 'agent-pan-101', status: 'stopped' }] as SeededIssue['agents'];
    const start = await open(page, '/work/board?issue=PAN-101', look, { issues: [issue({ issue: { hasPlan: true }, derived: { state: 'planned', planWritten: true } as SeededIssue['derived'] })] });
    await reach(band(page).getByRole('button', { name: 'Start work' }), 'on screen');
    await band(page).getByRole('button', { name: 'Start work' }).click();
    await expect.poll(() => start.sent).toEqual([{ url: 'POST /api/agents', body: { issueId: 'PAN-101' } }]);
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    const merge = await open(page, '/work/board?issue=PAN-101', look, { issues: [issue({ agents: stopped, derived: { state: 'ready', pr: { ...PR, reviewState: 'approved', approvedAtHead: true } } as SeededIssue['derived'] })] });
    await reach(band(page).getByRole('button', { name: 'Merge to main' }), 'on screen');
    await band(page).getByRole('button', { name: 'Merge to main' }).click();
    const sure = page.getByRole('alertdialog').getByRole('button', { name: /^Merge/ });
    await sure.click();
    await expect.poll(() => merge.sent.map(({ url }) => url)).toEqual(['POST /api/issues/PAN-101/merge']);
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    const resume = await open(page, '/work/board?issue=PAN-101', look, { issues: [issue({ agents: stopped, derived: { state: 'changes-requested', pr: { ...PR, reviewState: 'changes-requested' } } as SeededIssue['derived'] })] });
    await drawer(page).getByTestId('issue-action-overflow-button').click();
    await page.getByRole('menuitem').and(page.getByTestId('issue-action-resumeSession')).click();
    await expect.poll(() => resume.sent.map(({ url }) => url)).toEqual(['POST /api/agents/agent-pan-101/resume']);
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    const clean = await open(page, '/work/board?issue=PAN-101', look, { issues: [issue({ issue: { state: 'done', status: 'Done', completedAt: minutesAgo(30), workspacePath: stack(true).path }, derived: { state: 'closed', pr: { ...PR, state: 'merged', merged: true } } as SeededIssue['derived'] })] });
    await expect(drawer(page).getByTestId('drawer-details-test-stack')).toBeVisible({ timeout: 30_000 });
    await drawer(page).getByTestId('issue-action-overflow-button').click();
    await page.getByRole('menuitem', { name: 'Danger' }).click();
    await page.getByTestId('issue-action-destroyWorkspace').click();
    expect(clean.sent, 'nothing before the question is answered').toEqual([]);
    await page.getByRole('alertdialog').getByRole('textbox').fill('Delete workspace');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete workspace' }).click();
    await expect.poll(() => clean.sent.map(({ url }) => url)).toEqual(['POST /api/issues/PAN-101/cleanup-workspace']);
  });

  test(`the line of the Agents page at ${at}: the issue, its state and the starter`, async ({ page }) => {
    const starter = 'The conversation that plans the work of the whole week for the project list and for each of its windows';
    await page.route('**/api/agent-directory?*', (route) => route.fulfill({ json: {} }));
    await open(page, '/agents?view=history', look);
    const entry = (id: string, over: object) => ({
      id, kind: 'agent', label: 'work', location: 'local', projectKey: 'overdeck', issueId: null, issueTitle: null, parentId: null, role: 'work', harness: 'claude-code', model: 'claude-opus-5-6', state: 'working',
      startedAt: minutesAgo(40), lastActivityAt: minutesAgo(1), costUsd: 1.2, source: 'overdeck', transcript: { route: 'agent', agentId: id }, ...over,
    });
    await page.route('**/api/agent-directory?*', (route) => route.fulfill({ json: {
      generatedAt: minutesAgo(0), windowHours: 24, entries: [entry('agent-pan-101', { issueId: 'PAN-101', issueTitle: LONG, parentId: 'conv-week' }), entry('conv-week', { kind: 'conversation', label: starter, transcript: null })],
    } }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    const row = (id: string) => page.locator(`[data-component="directory-row"][data-entry-id="${id}"]`);
    const line = page.locator('[data-component="directory-issue-line"]');
    await row('agent-pan-101').click({ timeout: 30_000 });
    await reach(line, 'on screen');
    await expect(line.locator('[data-component="directory-issue-word"]')).toHaveText('Needs you');
    const from = line.getByRole('button', { name: `Spawned by ${starter}` });
    expect(await from.evaluate((element) => element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1), 'the starter is not cut off').toBe(true);
    await fits(line);
    await picture(page, 'agents-page', look);
    for (const text of ['PAN-101', LONG]) {
      await line.getByText(text, { exact: true }).click({ position: { x: 5, y: 5 } });
      await expect(drawer(page)).toHaveAccessibleName('Issue PAN-101');
      await page.keyboard.press('Escape');
      await expect(drawer(page)).toHaveCount(0);
    }
    await from.click();
    await expect(row('conv-week')).toHaveAttribute('aria-selected', 'true');
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`an unfolded row of the left column, ${theme}: its agents, its conversation and "Full page", and it reads nothing for itself`, async ({ page }) => {
    const look: Look = { width: 1440, theme };
    const { sent } = await open(page, '/resources', look, { leftColumn: true });
    const session = { type: 'work', sessionId: 'agent-pan-101', model: 'claude-opus-5-6', startedAt: minutesAgo(40), duration: 2400, status: 'running', presence: 'active', hasJsonl: true };
    const features = [{ issueId: 'PAN-101', title: LONG, sessions: [session] }];
    await page.route('**/api/session-trees*', (route) => route.fulfill({ json: { trees: [{ projectKey: 'overdeck', features }] } }));
    await page.goto(`${dashboard.baseUrl}/command-deck/overdeck`, { waitUntil: 'domcontentloaded' });
    const list = page.getByTestId('left-issues');
    const row = list.locator('[data-component="feature-item"][data-issue-id="PAN-101"]');
    await expect(row).toBeVisible({ timeout: 30_000 });
    // The project home beside it reads the same issue while it loads.
    const asked: string[] = [];
    await page.waitForLoadState('networkidle');
    page.on('request', (request) => { if (/PAN-101|containers|resource-details/i.test(request.url())) asked.push(new URL(request.url()).pathname); });
    await row.getByRole('button', { name: /^Expand/ }).click();
    const agent = row.locator('[class*="sessionList"] [class*="sessionNode"]').filter({ hasText: /work/i }).first();
    await reach(agent, 'on screen');
    await expect(row.getByTestId('conversation-8031')).toContainText('How the list is stored');
    await expect(row.getByRole('button', { name: /^(start|resume|merge|clean|stack|reap)/i })).toHaveCount(0);
    await fits(list);
    await picture(page, 'left-column', look);
    expect(asked, 'an unfolded row reads nothing for itself').toEqual([]);
    await agent.click({ button: 'right' });
    await expect(page.getByRole('menuitem').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await row.getByText('PAN-101', { exact: true }).click({ button: 'right' });
    await expect(page.getByRole('menuitem').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await row.getByRole('button', { name: 'Full page' }).click();
    await expect(page).toHaveURL(/\/command-deck\/overdeck\/PAN-101/);
    expect(sent).toEqual([]);
  });
}

test('God View: the tooltip, the ring on the orb of the drawer, the news, and full screen', async ({ page }) => {
  test.setTimeout(180_000); // The canvas has few frames a second without a graphics card.
  const look: Look = { width: 1440, theme: 'dark' };
  const working = (id: string): SeededIssue => ({ id, title: titleOf(id), issue: { state: 'in_progress', status: 'In Progress' }, agents: [{ id: `agent-${id.toLowerCase()}` }], derived: { state: 'working', agentLive: true } as SeededIssue['derived'] });
  await open(page, '/god-view', look, { issues: [working('PAN-101'), working('PAN-102')] });
  const canvas = page.getByLabel('Confluence pipeline river');
  // The ring is the only near-white line around an orb: 0 pixels of it without the ring.
  const ring = (at: { x: number; y: number }) => canvas.evaluate((element: HTMLCanvasElement, { x, y }) => {
    const box = element.getBoundingClientRect();
    const scale = element.width / box.width;
    const { data } = element.getContext('2d')!.getImageData((x - box.left - 60) * scale, (y - box.top - 60) * scale, 120 * scale, 120 * scale);
    let white = 0;
    for (let index = 0; index < data.length; index += 4) if (data[index]! > 235 && data[index + 1]! > 235 && data[index + 2]! > 235 && data[index + 3]! > 150) white += 1;
    return white;
  }, at);
  for (const id of ['PAN-102', 'PAN-101']) expect(await ring(await findOrb(page, id))).toBe(0);
  await expect(page.getByTestId('orb-tooltip')).toContainText('ev/m');
  await picture(page, 'god-view', look);
  const first = await pressOrb(page, 'PAN-101');
  await expect(drawer(page)).toHaveAccessibleName('Issue PAN-101');
  await expect.poll(() => ring(first)).toBeGreaterThan(20);
  await picture(page, 'god-view-drawer', look);

  const second = await pressOrbBehindDrawer(page, 'PAN-102');
  await expect(drawer(page)).toHaveAccessibleName('Issue PAN-102');
  await expect.poll(() => ring(second)).toBeGreaterThan(20);
  await expect.poll(() => ring(first)).toBe(0);
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
  await expect.poll(() => ring(second)).toBe(0);

  const news = page.locator('.god-view [data-issue="PAN-120"]');
  for (const part of [news.getByText('PAN-120', { exact: true }), news.getByText(titleOf('PAN-120'))]) {
    await part.click();
    await expect(drawer(page)).toHaveAccessibleName('Issue PAN-120');
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
  }

  const full = () => page.evaluate(() => document.fullscreenElement?.classList.contains('god-view') ?? false);
  for (const press of [() => pressOrb(page, 'PAN-101'), () => news.click()]) {
    await page.keyboard.press('f');
    await expect.poll(full, { message: 'God View is in full screen' }).toBe(true);
    await press();
    await expect(drawer(page)).toBeInViewport();
    expect(await full()).toBe(false);
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
  }
});

test('Changes asks again at most once in 5 seconds when both of its reads fail', async ({ page }) => {
  await open(page, '/work/board', { width: 1440, theme: 'light' });
  const asked = { git: 0, batch: 0 };
  await page.route('**/api/workspace-registry/ws-pan-101/git*', (route) => { asked.git += 1; return route.fulfill({ status: 500, json: {} }); });
  await page.route('**/api/merge-train/generations*', (route) => { asked.batch += 1; return route.fulfill({ status: 500, json: {} }); });
  await page.goto(`${dashboard.baseUrl}${drawerAt('changes')}`, { waitUntil: 'domcontentloaded' });
  const facts = drawer(page).getByTestId('issue-merge-facts');
  await expect(facts).toContainText('Pushed', { timeout: 30_000 });
  await expect.poll(() => Math.min(asked.git, asked.batch)).toBeGreaterThan(0);
  const before = { ...asked };
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    for (const id of ['overview', 'activity', 'changes']) await drawer(page).getByTestId(`drawer-tab-${id}`).click();
    await page.waitForTimeout(400);
  }
  expect(asked.git - before.git).toBeLessThanOrEqual(1);
  expect(asked.batch - before.batch).toBeLessThanOrEqual(1);
  await expect(facts).not.toContainText('behind');
  await expect(facts).not.toContainText('merge batch');
});
