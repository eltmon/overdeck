/**
 * PAN-6884: what `pan shutdown` stopped, in a real browser.
 *
 * Runs against an isolated dashboard with its own temp `OVERDECK_HOME`, never
 * the operator's. `npm run build` first. No drain runs: the offer a shutdown
 * seeds is written to the home's `restart-recovery-offer.json`, and the real
 * server loads it, prunes it against real conversation rows and serves it.
 *
 * The offer is answered for every browser once one resumes from it (PAN-7512):
 * a second context, which only looked, closes its dialog, and a third one that
 * loads afterwards gets none.
 *
 * Idle conversations resume through a stub `claude` in a fake `HOME`. The stub
 * shows no composer, so this spec does not prove that no message is sent;
 * `backend-restart-recovery.test.ts` proves that at the resume seam.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test, expect } from '@playwright/test';
import { nextResponse } from './fixtures/next-response.js';
import type { BackendRestartRecoverySnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(180_000);

const execFileAsync = promisify(execFile);
// Under test-results/ (git-ignored), so a run never dirties the checkout.
const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'test-results', 'pan-6884');

const BUSY = [['busy-1', 'Merge train follow-up'], ['busy-2', 'Calendar sync rollout']] as const;
const IDLE = [['idle-1', 'Release notes draft'], ['idle-2', 'Usage report question'], ['idle-3', 'Theme contrast review']] as const;

let root = '';
let home = '';
let fakeHome = '';
let stubDir = '';
let server: IsolatedDashboard | undefined;

const boot = () => startIsolatedDashboard({
  home,
  env: {
    HOME: fakeHome,
    PATH: `${stubDir}:${process.env.PATH ?? ''}`,
    OVERDECK_RESTART_RECOVERY_IN_PEER: '1',
    OVERDECK_RESTART_RECOVERY_ADMIT_ALL: '1',
  },
});

async function offerOf(): Promise<BackendRestartRecoverySnapshot> {
  return (await (await fetch(`${server!.baseUrl}/api/backend-restart-recovery`)).json()) as BackendRestartRecoverySnapshot;
}

test.beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'pan-6884-e2e-'));
  home = path.join(root, 'home');
  fakeHome = path.join(root, 'user-home');
  stubDir = path.join(root, 'stub');
  const workDir = path.join(fakeHome, 'work');
  for (const dir of [home, fakeHome, stubDir, workDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(stubDir, 'claude'), `#!/bin/sh\necho $$ >> "${path.join(stubDir, 'pids')}"\nexec sleep 600\n`);
  chmodSync(path.join(stubDir, 'claude'), 0o755);

  // The first boot creates the home's database and environment id.
  server = await boot();
  await server.stop({ keepHome: true });
  server = undefined;

  const endedAt = Date.now() - 60_000;
  const { environmentId } = JSON.parse(readFileSync(path.join(home, 'environment-id.json'), 'utf8')) as { environmentId: string };
  const db = new DatabaseSync(path.join(home, 'overdeck.db'));
  const insert = db.prepare(`
    INSERT INTO conversations
      (id, name, cwd, harness, model, title, title_source, created_at, ended_at, tmux_session, status, fork_retry_count,
       project_key, bare_context, skip_claude_md, environment_id)
    VALUES (?, ?, ?, 'claude-code', 'claude-sonnet-5-5', ?, 'auto', ?, ?, ?, 'ended', 0, 'uat', 0, 0, ?)
  `);
  for (const [name, title] of [...BUSY, ...IDLE]) {
    insert.run(randomUUID(), name, workDir, title, endedAt - 3_600_000, endedAt, `conv-${name}`, environmentId);
  }
  db.close();

  const details = Object.fromEntries([...BUSY, ...IDLE].map(([name]) => [name, {
    session: `conv-${name}`, projectKey: 'uat', projectName: 'UAT project', harness: 'claude-code', model: 'claude-sonnet-5-5', lastActivityAt: new Date(endedAt).toISOString(),
  }]));
  writeFileSync(path.join(home, 'restart-recovery-offer.json'), JSON.stringify({
    version: 1,
    cause: 'shutdown',
    lostAtMs: endedAt,
    names: BUSY.map(([name]) => name),
    agents: [],
    idle: IDLE.map(([name]) => name),
    stopped: { total: 11, interrupted: 2, idle: 3, settled: 6 },
    settled: true,
    endedAtSeen: {},
    details,
    notListed: [],
  }));
  server = await boot();
});

test.afterAll(async () => {
  await server?.stop({ keepHome: true });
  if (!root) return;
  const socket = `overdeck-${createHash('sha1').update(path.resolve(home)).digest('hex').slice(0, 8)}`;
  await execFileAsync('tmux', ['-L', socket, 'kill-server']).catch(() => undefined);
  const pidFile = path.join(stubDir, 'pids');
  for (const pid of (existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '').split('\n').map(Number).filter((value) => value > 1)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
  rmSync(root, { recursive: true, force: true });
});

test('the dialog counts what the shutdown stopped, and resumes an idle conversation only when checked', async ({ browser }) => {
  await expect.poll(async () => (await offerOf()).idle?.length ?? 0, { timeout: 60_000 }).toBe(3);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Other browsers of the same dashboard: one open before the resume, one loaded after it.
  const other = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const late = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(`${server!.baseUrl}/`);
    const dialog = page.getByRole('dialog', { name: 'Resume what pan shutdown stopped?' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toContainText('stopped 11 sessions: 2 with work to continue (agents, mid-turn conversations, the Flywheel), 3 open and idle and 6 settled.');

    const groups = dialog.getByTestId('restart-recovery-group');
    await expect(groups).toHaveCount(2);
    const idleGroup = groups.nth(1);
    await expect(idleGroup).toContainText('Idle conversations');
    for (const [, title] of BUSY) await expect(dialog.getByRole('checkbox', { name: title, exact: true })).toBeChecked();
    for (const [, title] of IDLE) await expect(idleGroup.getByRole('checkbox', { name: title, exact: true })).not.toBeChecked();
    await expect(dialog.getByRole('button', { name: /Resume 2 selected/ })).toBeFocused();
    await page.screenshot({ path: path.join(SHOTS, 'dialog-offer.png') });

    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
    await idleGroup.getByRole('checkbox', { name: IDLE[0][1], exact: true }).click();
    await page.screenshot({ path: path.join(SHOTS, 'dialog-idle-selected.png') });
    const otherPage = await other.newPage();
    await otherPage.goto(`${server!.baseUrl}/`);
    const otherDialog = otherPage.getByRole('dialog', { name: 'Resume what pan shutdown stopped?' });
    await expect(otherDialog).toBeVisible({ timeout: 30_000 });
    const posted = page.waitForRequest((request) => request.url().endsWith('/api/backend-restart-recovery/resume-all'));
    const doneRead = nextResponse(
      page,
      (request) => request.method() === 'GET' && new URL(request.url()).pathname === '/api/backend-restart-recovery',
      async (response) => ((await response.json().catch(() => null)) as { run?: { state?: string } } | null)?.run?.state === 'done',
    );
    await dialog.getByRole('button', { name: /Resume 1 selected/ }).click();
    expect((await posted).postDataJSON()).toEqual({ conversations: [], agents: [], idle: ['idle-1'] });
    // Answered here, so the dialog that opened by itself over there closes.
    await expect(otherDialog).toBeHidden({ timeout: 30_000 });

    await expect.poll(async () => {
      const { run } = await offerOf();
      return run?.state === 'done' ? run.results : null;
    }, { timeout: 90_000, intervals: [1_000] }).toEqual([{ name: 'idle-1', outcome: 'resumed' }]);
    // The dialog shows the result from its first read that carries the finished run.
    await doneRead;
    await expect(dialog.getByText('Resumed', { exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, 'dialog-done.png') });

    // The others are still offered; nothing resumed by itself.
    const after = await offerOf();
    expect(after.conversations.map((conversation) => conversation.name)).toEqual(BUSY.map(([name]) => name));
    expect(after.idle?.map((conversation) => conversation.name)).toEqual(['idle-2', 'idle-3']);
    expect(after.answered).toBe(true);

    const latePage = await late.newPage();
    await latePage.goto(`${server!.baseUrl}/`);
    const resumeButton = latePage.getByTestId('topbar-resume-offer');
    await expect(resumeButton).toContainText('2', { timeout: 30_000 });
    await expect(latePage.getByRole('dialog')).toHaveCount(0);
  } finally {
    await context.close();
    await other.close();
    await late.close();
  }
});
