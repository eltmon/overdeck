/**
 * PAN-6558 — an open conversation keeps showing new turns without a page
 * reload, against an isolated dashboard (never the operator's :3011).
 *
 * Three cases, each of which left the view stale until a reload before the fix:
 *   1. Claude: the conversation's session rotates to a new file, written by a
 *      process other than the dashboard (this test), so the in-process
 *      session-changed notice never reaches the server. The stream's 5 s
 *      re-resolve must find the new file. Then the dashboard restarts and an
 *      append to the new file must still arrive.
 *   2. Codex: an append arrives live, and again after a dashboard restart.
 *   3. Claude: the stored cwd differs from the project dir that holds the
 *      transcript (a repo renamed after the session ran). The stream must tail
 *      the file a reload reads (the by-id search), not the cwd-computed path.
 *
 * Rows are seeded before the first boot with the same createConversation the
 * server uses. No harness runs, so last-attached times are set an hour ahead:
 * otherwise the lifecycle sweep ends a row whose session is missing after its
 * 30 s spawn grace, and the page stops streaming an ended conversation.
 *
 * `npm run build` first: the fixture serves `dist`.
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Browser, type Page } from '@playwright/test';
import { claudeProjectDir, claudeProjectsRoot } from '../../../lib/runtimes/storage/claude-code.js';
import { codexAgentSessionsDir } from '../../../lib/runtimes/storage/codex.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { recordFrames, type EventLog } from './fixtures/event-log.js';

const ROTATED = 'rotate-feed-6558';
const CODEX = 'codex-feed-6558';
const STALE = 'stale-cwd-feed-6558';
const CODEX_THREAD = '01a27500-0000-7000-8000-000000006558';
/** `text` has arrived over `/ws/rpc`, bounded only by the test; then the page shows it (PAN-7031). */
async function expectLive(page: Page, frames: EventLog<string>, text: string): Promise<void> {
  await frames.until((frame) => frame.includes(text));
  await expect(page.getByText(text).first()).toBeVisible();
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);

let root = '';
let home = '';
let env: Record<string, string> = {};
let dashboard: IsolatedDashboard | undefined;
let rotatedCwd = '';
let rotatedProjectDir = '';
let staleSessionFile = '';
let staleSessionId = '';
let staleCwd = '';
let rolloutFile = '';

function claudeUser(sessionId: string, cwd: string, uuid: string, text: string): string {
  return `${JSON.stringify({
    type: 'user', sessionId, cwd, uuid, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] },
  })}\n`;
}

function claudeAssistant(sessionId: string, cwd: string, uuid: string, parentUuid: string, text: string): string {
  return `${JSON.stringify({
    type: 'assistant', sessionId, cwd, uuid, parentUuid, timestamp: new Date().toISOString(),
    message: { id: `msg_${uuid}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] },
  })}\n`;
}

let codexClock = Date.parse('2026-12-14T00:00:00.000Z');
function codexRecord(type: string, payload: Record<string, unknown>): string {
  codexClock += 1_000;
  return `${JSON.stringify({ type, timestamp: new Date(codexClock).toISOString(), payload })}\n`;
}

function logLines(prefix: string): string[] {
  try {
    return readFileSync(join(home, 'logs', 'dashboard.log'), 'utf8').split('\n').filter((line) => line.includes(prefix));
  } catch {
    return [];
  }
}

async function conversationId(name: string): Promise<number> {
  const rows = await (await fetch(`${dashboard!.baseUrl}/api/conversations`)).json() as unknown;
  const list = (Array.isArray(rows) ? rows : (rows as { conversations?: unknown[] }).conversations ?? []) as Array<{ id: number; name: string }>;
  const row = list.find((entry) => entry.name === name);
  expect(row, `seeded conversation ${name} is listed`).toBeDefined();
  return row!.id;
}

async function openConversation(browser: Browser, name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const frames = recordFrames(page);
  await page.goto(`${dashboard!.baseUrl}/conv/${await conversationId(name)}`);
  return { context, page, frames };
}

async function restartDashboard(): Promise<void> {
  const { port } = dashboard!;
  await dashboard!.stop({ keepHome: true });
  dashboard = await startIsolatedDashboard({ home, port, env });
}

function printStreamLog(): void {
  // eslint-disable-next-line no-console
  console.log([
    ...logLines('[ws-rpc] subscribeConversationMessages invoked'),
    ...logLines('[conv-stream]'),
    ...logLines('[conv-watch]'),
  ].join('\n'));
}

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-6558-live-'));
  home = join(root, 'overdeck-home');
  const fakeHome = join(root, 'user-home');
  rotatedCwd = join(root, 'project');
  staleCwd = join(root, 'renamed-project');
  for (const dir of [home, fakeHome, rotatedCwd, staleCwd]) mkdirSync(dir, { recursive: true });
  const projectsRoot = claudeProjectsRoot(fakeHome);

  // 1. Claude session A, in the cwd's project dir.
  const sessionA = randomUUID();
  rotatedProjectDir = claudeProjectDir(rotatedCwd, projectsRoot);
  mkdirSync(rotatedProjectDir, { recursive: true });
  writeFileSync(join(rotatedProjectDir, `${sessionA}.jsonl`),
    claudeUser(sessionA, rotatedCwd, 'u1', 'seeded question 6558') + claudeAssistant(sessionA, rotatedCwd, 'a1', 'u1', 'seeded answer 6558'));

  // 2. Codex: the thread id file and a rollout in the conversation's codex home.
  const agentDir = join(home, 'agents', CODEX);
  const sessionsDir = join(codexAgentSessionsDir(agentDir), '2026', '12', '14');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(agentDir, 'codex-thread-id'), `${CODEX_THREAD}\n`);
  rolloutFile = join(sessionsDir, `rollout-2026-12-14T00-00-00-${CODEX_THREAD}.jsonl`);
  writeFileSync(rolloutFile, [
    codexRecord('session_meta', { id: CODEX_THREAD, model_provider: 'openai' }),
    codexRecord('turn_context', { turn_id: 't1', model: 'gpt-5.5' }),
    codexRecord('event_msg', { type: 'user_message', message: 'codex seeded question 6558' }),
    codexRecord('event_msg', { type: 'agent_message', message: 'codex seeded answer 6558' }),
  ].join(''));

  // 3. Claude, stale cwd: the row names renamed-project, the transcript lives under project.
  staleSessionId = randomUUID();
  staleSessionFile = join(rotatedProjectDir, `${staleSessionId}.jsonl`);
  writeFileSync(staleSessionFile,
    claudeUser(staleSessionId, rotatedCwd, 'u1', 'stale seeded question 6558') + claudeAssistant(staleSessionId, rotatedCwd, 'a1', 'u1', 'stale seeded answer 6558'));

  // Seed the rows with the server's own write path, in this home, before the first boot.
  process.env.OVERDECK_HOME = home;
  const { createConversation } = await import('../../../lib/overdeck/conversations.js');
  const { getOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
  createConversation({ name: ROTATED, tmuxSession: ROTATED, cwd: rotatedCwd, claudeSessionId: sessionA, harness: 'claude-code', title: 'PAN-6558 rotation' });
  createConversation({ name: CODEX, tmuxSession: CODEX, cwd: rotatedCwd, harness: 'codex', title: 'PAN-6558 codex' });
  createConversation({ name: STALE, tmuxSession: STALE, cwd: staleCwd, claudeSessionId: staleSessionId, harness: 'claude-code', title: 'PAN-6558 stale cwd' });
  const later = Date.now() + 3_600_000;
  for (const name of [ROTATED, CODEX, STALE]) {
    getOverdeckDatabase().prepare('UPDATE conversations SET last_attached_at = ? WHERE name = ?').run(later, name);
  }

  env = { HOME: fakeHome };
  dashboard = await startIsolatedDashboard({ home, env });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

test('Claude: rotation without a write-door notice, then a restart (PAN-6558)', async ({ browser }) => {
  const { context, page, frames } = await openConversation(browser, ROTATED);
  try {
    await expect(page.getByText('seeded answer 6558').first()).toBeVisible({ timeout: 30_000 });

    // Session B: A's history plus a new answer. The locator changes from THIS process,
    // so the server never sees the in-process session-changed notice.
    const sessionB = randomUUID();
    const sessionFileB = join(rotatedProjectDir, `${sessionB}.jsonl`);
    writeFileSync(sessionFileB,
      claudeUser(sessionB, rotatedCwd, 'u1', 'seeded question 6558')
      + claudeAssistant(sessionB, rotatedCwd, 'a1', 'u1', 'seeded answer 6558')
      + claudeAssistant(sessionB, rotatedCwd, 'a2', 'a1', 'rotated answer 6558'));
    const { setConversationClaudeSessionId } = await import('../../../lib/overdeck/conversations.js');
    setConversationClaudeSessionId(ROTATED, sessionB);
    await expectLive(page, frames, 'rotated answer 6558');

    const opensBefore = logLines(`[conv-stream] open ${ROTATED} `).length;
    await restartDashboard();
    // The tab re-subscribed and the new server sent its first event, so the append
    // below must arrive through the watcher, not inside the resume delta.
    await expect.poll(() => logLines(`[conv-stream] open ${ROTATED} `).length, { timeout: 60_000 }).toBeGreaterThan(opensBefore);

    appendFileSync(sessionFileB, claudeAssistant(sessionB, rotatedCwd, 'a3', 'a2', 'appended after restart 6558'));
    await expectLive(page, frames, 'appended after restart 6558');
  } finally {
    printStreamLog();
    await context.close();
  }
});

test('Codex: live append, then a restart (PAN-6558)', async ({ browser }) => {
  const { context, page, frames } = await openConversation(browser, CODEX);
  try {
    await expect(page.getByText('codex seeded answer 6558').first()).toBeVisible({ timeout: 30_000 });

    appendFileSync(rolloutFile, codexRecord('event_msg', { type: 'agent_message', message: 'codex live append 6558' }));
    await expectLive(page, frames, 'codex live append 6558');

    const opensBefore = logLines(`[conv-stream] full-parse open file=${rolloutFile} `).length;
    await restartDashboard();
    await expect.poll(() => logLines(`[conv-stream] full-parse open file=${rolloutFile} `).length, { timeout: 60_000 }).toBeGreaterThan(opensBefore);

    appendFileSync(rolloutFile, codexRecord('event_msg', { type: 'agent_message', message: 'codex appended after restart 6558' }));
    await expectLive(page, frames, 'codex appended after restart 6558');
  } finally {
    printStreamLog();
    await context.close();
  }
});

test('Claude: stale cwd streams the file a reload reads (PAN-6558)', async ({ browser }) => {
  const { context, page, frames } = await openConversation(browser, STALE);
  try {
    await expect(page.getByText('stale seeded answer 6558').first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => logLines(`[conv-stream] open ${STALE} `).length, { timeout: 15_000 }).toBeGreaterThan(0);

    appendFileSync(staleSessionFile, claudeAssistant(staleSessionId, rotatedCwd, 'a2', 'a1', 'stale appended 6558'));
    await expectLive(page, frames, 'stale appended 6558');
  } finally {
    printStreamLog();
    await context.close();
  }
});
