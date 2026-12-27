/**
 * PAN-5803: the restart-recovery dialog in a real browser.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). `npm run build` first: the fixture
 * serves the built frontend from `dist`.
 *
 * 1. **The dialog** (stubbed): `GET /api/backend-restart-recovery` answers an
 *    unclean-restart (`reboot`) snapshot of two projects; the POST routes are
 *    stubbed and their bodies recorded.
 * 2. **End to end** (nothing stubbed): a real isolated home with a seeded
 *    conversation row, a run marker rewritten as an unclean end, and a recent
 *    `sessions.json`. The server seeds the offer by itself, and Resume selected
 *    resumes the conversation through a stub `claude` on `PATH` (fake `HOME`),
 *    on the home's own tmux socket, never the host's terminal backend, with
 *    `OVERDECK_RESTART_RECOVERY_ADMIT_ALL=1`, so Resume all never waits for
 *    the governor.
 *
 * Each test is a fresh browser context, so localStorage (the seen-incident
 * marker) starts empty.
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import type { BackendRestartRecoverySnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fakeNeedsYouFeeds } from './fixtures/needs-you-feeds.js';
import { nextResponse } from './fixtures/next-response.js';

test.setTimeout(120_000);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
// Under test-results/ (git-ignored), so a run never dirties the checkout.
const SCREENSHOT_PATH = path.join(REPO_ROOT, 'src', 'dashboard', 'frontend', 'test-results', 'pan-5803', 'restart-recovery-dialog.png');

const SNAPSHOT: BackendRestartRecoverySnapshot = {
  lostAt: '2026-12-01T19:04:00.000Z',
  cause: 'reboot',
  conversations: [
    { name: 'flywheel', title: 'Flywheel', session: 'conv-flywheel', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'opus-5-5', lastActivityAt: '2026-12-01T19:04:00.000Z' },
    { name: 'dialog-handoff', title: 'Boot resume dialog handoff', session: 'conv-4112', projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'opus-5-5', lastActivityAt: '2026-12-01T19:03:00.000Z' },
    { name: 'calendar', title: 'Calendar sync rollout', session: 'conv-4087', projectKey: 'myn', projectName: 'Mind Your Now', harness: 'codex', model: 'gpt-5.6', lastActivityAt: '2026-12-01T19:02:00.000Z' },
  ],
  agents: [
    { id: 'agent-min-1151', issueId: 'MIN-1151', label: 'MIN-1151 work agent', role: 'work', session: 'agent-min-1151', projectKey: 'myn', projectName: 'Mind Your Now', harness: 'claude-code', model: 'sonnet-5-5', lastActivityAt: '2026-12-01T19:00:00.000Z' },
  ],
  run: null,
  notListed: [{ id: 'paused-one', kind: 'conversation', label: 'Paused one', reason: 'paused' }],
  pressure: { band: 'ok', availableBytes: 38.4 * 1024 ** 3 },
};

interface Recorded { path: string; body: unknown }

async function installFixtures(page: Page, posts: Recorded[]): Promise<void> {
  // After a Later the offer reads as answered, as the server answers it (PAN-7512).
  let answered = false;
  const offer = (): BackendRestartRecoverySnapshot => (answered ? { ...SNAPSHOT, answered: true } : SNAPSHOT);
  await fakeNeedsYouFeeds(page, { backendRestart: SNAPSHOT });
  // Registered last, so these two win over the fixed bodies above.
  await page.route(/\/api\/needs-you\/feeds(\?|$)/, (route) => route.fulfill({ json: { revision: answered ? 2 : 1, feeds: { backendRestart: offer() } } }));
  await page.route('**/api/backend-restart-recovery', (route) => route.fulfill({ json: offer() }));
  await page.route(/\/api\/backend-restart-recovery\/(resume-all|later|dismiss|stop)$/, async (route) => {
    const request = route.request();
    const text = request.postData();
    const pathname = new URL(request.url()).pathname;
    posts.push({ path: pathname, body: text ? JSON.parse(text) : null });
    if (pathname.endsWith('/later')) {
      answered = true;
      await route.fulfill({ json: { answered: true } });
      return;
    }
    await route.fulfill({ status: 202, json: { started: true, conversations: 1 } });
  });
}

let dashboard: IsolatedDashboard | undefined;
let context: BrowserContext | undefined;

test.afterEach(async () => {
  await context?.close();
  context = undefined;
});

async function openPage(browser: import('@playwright/test').Browser, posts: Recorded[]): Promise<Page> {
  if (!dashboard) throw new Error('no dashboard');
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await installFixtures(page, posts);
  await page.goto(`${dashboard.baseUrl}/`);
  return page;
}

test.describe('PAN-5803 restart-recovery dialog', () => {
  test.beforeAll(async () => {
    dashboard = await startIsolatedDashboard();
  });

  test.afterAll(async () => {
    await dashboard?.stop();
    dashboard = undefined;
  });

  test('opens on load with one group per project, every item checked', async ({ browser }) => {
    const page = await openPage(browser, []);
    const dialog = page.getByRole('dialog', { name: 'Resume what was running before the restart?' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByTestId('restart-recovery-group')).toHaveCount(2);
    await expect(dialog.getByText('Mind Your Now', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Overdeck', { exact: true })).toBeVisible();
    const boxes = dialog.getByTestId('restart-recovery-item').getByRole('checkbox');
    await expect(boxes).toHaveCount(4);
    for (const box of await boxes.all()) await expect(box).toBeChecked();
    await expect(dialog.getByRole('button', { name: /Resume 4 selected/ })).toBeEnabled();
    await page.screenshot({ path: SCREENSHOT_PATH });
  });

  // The Needs-you card with Review… lives in the project-scoped Stage; on Home
  // the same decision is a Needs-you row whose Open button shows the dialog.
  test('Later closes it; after a reload it stays closed and the Needs-you row reopens it', async ({ browser }) => {
    const posts: Recorded[] = [];
    const page = await openPage(browser, posts);
    const dialog = page.getByRole('dialog', { name: 'Resume what was running before the restart?' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Later', exact: true }).click();
    await expect(dialog).toBeHidden();
    // The server holds the answer now, so the browser keeps no mark of its own.
    await expect.poll(() => page.evaluate(() => localStorage.getItem('overdeck.restartRecovery.seenIncident'))).toBeNull();

    await page.reload();
    const row = page.getByText('4 sessions stopped by an unclean restart', { exact: true });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(dialog).toBeVisible();
    expect(posts).toEqual([{
      path: '/api/backend-restart-recovery/later',
      body: { conversations: ['flywheel', 'dialog-handoff', 'calendar'], agents: ['agent-min-1151'] },
    }]);
  });

  test('the Needs-you card on /activity reopens a seen incident with Review…', async ({ browser }) => {
    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await installFixtures(page, []);
    await page.addInitScript((id) => localStorage.setItem('overdeck.restartRecovery.seenIncident', id), `reboot:${SNAPSHOT.lostAt}`);
    await page.goto(`${dashboard!.baseUrl}/activity`);
    const dialog = page.getByRole('dialog', { name: 'Resume what was running before the restart?' });
    const activityFeed = page.getByTestId('activity-feed-tab');
    const card = activityFeed.getByTestId('backend-restart-card');
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card).toContainText('Unclean restart');
    await expect(card).toContainText('4 stopped: Flywheel, Boot resume dialog handoff, Calendar sync rollout, +1');
    await expect(dialog).toBeHidden();
    await card.getByRole('button', { name: 'Review…', exact: true }).click();
    await expect(dialog).toBeVisible();
  });

  test('Enter on open resumes every item', async ({ browser }) => {
    const posts: Recorded[] = [];
    const page = await openPage(browser, posts);
    const dialog = page.getByRole('dialog', { name: 'Resume what was running before the restart?' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByRole('button', { name: /Resume 4 selected/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]!.body).toEqual({ conversations: ['flywheel', 'dialog-handoff', 'calendar'], agents: ['agent-min-1151'] });
  });

  test('unchecking one item and pressing Enter posts a selection without it', async ({ browser }) => {
    const posts: Recorded[] = [];
    const page = await openPage(browser, posts);
    const dialog = page.getByRole('dialog', { name: 'Resume what was running before the restart?' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    const calendar = dialog.getByRole('checkbox', { name: 'Calendar sync rollout', exact: true });
    await calendar.click();
    await expect(calendar).not.toBeChecked();
    await page.keyboard.press('Enter');
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({
      path: '/api/backend-restart-recovery/resume-all',
      body: { conversations: ['flywheel', 'dialog-handoff'], agents: ['agent-min-1151'] },
    });
  });
});

// ── End to end on an isolated home ──────────────────────────────────────────

const execFileAsync = promisify(execFile);
const CONV = 'uat-restart';
const CONV_TITLE = 'UAT restart conversation';

interface RunMarker { version: 1; pid: number; startedAt: string; hostBootAt: string; aliveAt: string; cleanExitAt: string | null }

test.describe('PAN-5803 unclean restart, end to end', () => {
  test.describe.configure({ mode: 'serial' });

  let root = '';
  let home = '';
  let fakeHome = '';
  let stubDir = '';
  let workDir = '';
  let server: IsolatedDashboard | undefined;

  const markerPath = () => path.join(home, 'dashboard-run.json');
  const readMarker = (): RunMarker => JSON.parse(readFileSync(markerPath(), 'utf8')) as RunMarker;
  // The fixture runs a peer dashboard (no Deacon, no shared sidecars); the
  // restart-recovery service and its run marker opt in to run there, and its
  // Resume all does not wait for the resource governor, so the test checks
  // the dialog and the resume, not the runner's CPU (PAN-5836).
  const boot = () => startIsolatedDashboard({
    home,
    env: {
      HOME: fakeHome,
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      OVERDECK_RESTART_RECOVERY_IN_PEER: '1',
      OVERDECK_RESTART_RECOVERY_ADMIT_ALL: '1',
    },
  });
  const offerOf = async (): Promise<BackendRestartRecoverySnapshot> => {
    const response = await fetch(`${server!.baseUrl}/api/backend-restart-recovery`);
    return (await response.json()) as BackendRestartRecoverySnapshot;
  };

  test.beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'pan-5803-e2e-'));
    home = path.join(root, 'home');
    fakeHome = path.join(root, 'user-home');
    stubDir = path.join(root, 'stub');
    // A resume refuses a cwd outside the server's HOME (cwd-containment.ts).
    workDir = path.join(fakeHome, 'work');
    for (const dir of [home, fakeHome, stubDir, workDir]) mkdirSync(dir, { recursive: true });
    // `exec` keeps the PID, so afterAll can kill every stub the dashboard started.
    writeFileSync(path.join(stubDir, 'claude'), `#!/bin/sh\necho $$ >> "${path.join(stubDir, 'pids')}"\nexec sleep 600\n`);
    chmodSync(path.join(stubDir, 'claude'), 0o755);
  });

  test.afterAll(async () => {
    await server?.stop({ keepHome: true });
    const socket = `overdeck-${createHash('sha1').update(path.resolve(home)).digest('hex').slice(0, 8)}`;
    await execFileAsync('tmux', ['-L', socket, 'kill-server']).catch(() => undefined);
    const stubPids = existsSync(path.join(stubDir, 'pids')) ? readFileSync(path.join(stubDir, 'pids'), 'utf8').split('\n') : [];
    const rootPids = root ? (await execFileAsync('pgrep', ['-f', root]).then((r) => r.stdout, () => '')).split('\n') : [];
    for (const pid of [...stubPids, ...rootPids].map(Number).filter((pid) => pid > 1 && pid !== process.pid)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('a clean stop stamps the run marker, and the next boot offers nothing', async () => {
    server = await boot();
    // The run marker is written by the boot's background step, after health turns green.
    await expect.poll(() => existsSync(markerPath()), { timeout: 30_000 }).toBe(true);
    const first = readMarker();
    expect(first.cleanExitAt).toBeNull();
    await server.stop({ keepHome: true });
    expect(readMarker().cleanExitAt).not.toBeNull();

    server = await boot();
    await expect.poll(() => readMarker().cleanExitAt, { timeout: 30_000 }).toBeNull();
    expect((await offerOf()).lostAt).toBeNull();
    await server.stop({ keepHome: true });
    server = undefined;
  });

  test('after an unclean end the dialog lists the conversation, Later keeps the row, and Resume selected resumes it', async ({ browser }) => {
    // A local conversation row, live when the last run ended.
    const environmentId = (JSON.parse(readFileSync(path.join(home, 'environment-id.json'), 'utf8')) as { environmentId: string }).environmentId;
    const db = new DatabaseSync(path.join(home, 'overdeck.db'));
    db.prepare(`
      INSERT INTO conversations
        (id, name, cwd, harness, model, title, title_source, created_at, tmux_session, status, fork_retry_count,
         project_key, bare_context, skip_claude_md, environment_id)
      VALUES (?, ?, ?, 'claude-code', 'claude-sonnet-5-5', ?, 'auto', ?, ?, 'active', 0, 'uat', 0, 0, ?)
    `).run(randomUUID(), CONV, workDir, CONV_TITLE, Date.now() - 60 * 60_000, `conv-${CONV}`, environmentId);
    db.close();

    // The last run died a minute ago without a clean stamp, on this host boot.
    const marker = readMarker();
    const aliveMs = Date.now() - 60_000;
    writeFileSync(markerPath(), JSON.stringify({ ...marker, pid: 1, aliveAt: new Date(aliveMs).toISOString(), cleanExitAt: null }));

    // The conversation wrote its transcript index two minutes before that.
    const sessionDir = path.join(home, 'agents', `conv-${CONV}`);
    mkdirSync(sessionDir, { recursive: true });
    const indexPath = path.join(sessionDir, 'sessions.json');
    writeFileSync(indexPath, `${JSON.stringify({ sessionId: randomUUID(), at: new Date(aliveMs - 120_000).toISOString(), source: 'heartbeat', harness: 'claude-code' })}\n`);
    utimesSync(indexPath, (aliveMs - 120_000) / 1000, (aliveMs - 120_000) / 1000);

    server = await boot();
    await expect.poll(async () => {
      const offer = await offerOf();
      return offer.cause === 'reboot' ? offer.conversations.map((conversation) => conversation.name) : [];
    }, { timeout: 90_000, intervals: [1_000] }).toEqual([CONV]);
    expect((await offerOf()).lostAt).toBe(new Date(aliveMs).toISOString());

    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${server.baseUrl}/`);
    const dialog = page.getByRole('dialog', { name: 'Resume what was running before the restart?' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    const group = dialog.getByTestId('restart-recovery-group');
    await expect(group).toHaveCount(1);
    await expect(group).toContainText('uat');
    await expect(group).toContainText(CONV_TITLE);
    await dialog.getByRole('button', { name: 'Later', exact: true }).click();
    await expect(dialog).toBeHidden();

    await page.reload();
    await expect(page.getByText('1 session stopped by an unclean restart', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(dialog).toBeVisible();
    const doneRead = nextResponse(
      page,
      (request) => request.method() === 'GET' && new URL(request.url()).pathname === '/api/backend-restart-recovery',
      async (response) => ((await response.json().catch(() => null)) as { run?: { state?: string } } | null)?.run?.state === 'done',
    );
    await dialog.getByRole('button', { name: /Resume 1 selected/ }).click();

    await expect.poll(async () => {
      const run = (await offerOf()).run;
      if (run?.state === 'done') return run.results.map((result) => `${result.name}:${result.outcome}:${result.reason ?? ''}`);
      return [run ? `not done: state=${run.state} waitingForPressure=${run.waitingForPressure} current=${run.current ?? 'none'}` : 'not done: no run'];
    }, { timeout: 90_000, intervals: [1_000] }).toEqual([`${CONV}:resumed:`]);
    // The dialog shows the result from its first read that carries the finished run.
    await doneRead;
    await expect(dialog.getByText('Resumed', { exact: true })).toBeVisible();
  });
});
