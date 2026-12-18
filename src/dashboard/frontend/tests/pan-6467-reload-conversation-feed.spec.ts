// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-6467 — an open conversation tab keeps updating across a dashboard
 * restart, live, against an isolated dashboard (never the operator's :3011).
 *
 * The issue's reproduce steps:
 *   1. seed one Claude conversation the server can stream: a transcript under a
 *      fake HOME's ~/.claude/projects, a conversation row that names its session
 *      id, and a subagents/ directory with a few multi-MB transcripts, so the
 *      first subagent listing after a restart is a measurable cold read;
 *   2. open /conv/<id> in a fresh browser context and wait for the seeded row;
 *   3. stop the server (home kept) and start it again on the same port and home;
 *   4. wait until the new server has sent the re-subscribed tab its first event
 *      (its `[conv-stream] open` log line), so the append below must arrive
 *      through the watcher, not inside the resume delta;
 *   5. append a user record to the transcript (a message sent from another
 *      surface) and assert it renders within 15 s without a page reload.
 *
 * The row is seeded before the first boot with the same createConversation the
 * server uses. No harness runs, so its last-attached time is set an hour ahead:
 * otherwise the lifecycle sweep ends a row whose session is missing after its
 * 30 s spawn grace, and the page stops streaming an ended conversation.
 *
 * `npm run build` first: the fixture serves `dist`.
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { claudeProjectDir, claudeProjectsRoot } from '../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const CONVERSATION = 'reload-feed-6467';
const SUBAGENT_COUNT = 4;
const SUBAGENT_BYTES = 16 * 1024 * 1024;

test.setTimeout(240_000);

let root = '';
let dashboard: IsolatedDashboard | undefined;

function userRecord(sessionId: string, cwd: string, uuid: string, text: string): string {
  return `${JSON.stringify({
    type: 'user', sessionId, cwd, uuid, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] },
  })}\n`;
}

function assistantRecord(sessionId: string, cwd: string, uuid: string, parentUuid: string, text: string): string {
  return `${JSON.stringify({
    type: 'assistant', sessionId, cwd, uuid, parentUuid, timestamp: new Date().toISOString(),
    message: { id: `msg_${uuid}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] },
  })}\n`;
}

/** A sidechain transcript of about `bytes` bytes of ordinary records, read in full by a cold listing. */
function writeSubagent(dir: string, agentId: string, sessionId: string, cwd: string, bytes: number): void {
  const line = assistantRecord(sessionId, cwd, `${agentId}-a`, `${agentId}-u`, 'x'.repeat(4_000));
  const lines = Math.ceil(bytes / line.length);
  writeFileSync(join(dir, `agent-${agentId}.jsonl`), line.repeat(lines));
  writeFileSync(join(dir, `agent-${agentId}.meta.json`), JSON.stringify({
    agentType: 'general-purpose', description: `subagent ${agentId}`, toolUseId: `toolu_${agentId}`, spawnDepth: 1,
  }));
}

function logLines(home: string, prefix: string): string[] {
  try {
    return readFileSync(join(home, 'logs', 'dashboard.log'), 'utf8').split('\n').filter((line) => line.includes(prefix));
  } catch {
    return [];
  }
}

test.afterAll(async () => {
  await dashboard?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

test('an open conversation tab shows a message appended after a dashboard restart (PAN-6467)', async ({ browser }) => {
  root = mkdtempSync(join(tmpdir(), 'pan-6467-live-'));
  const home = join(root, 'overdeck-home');
  const fakeHome = join(root, 'user-home');
  const cwd = join(root, 'project');
  for (const dir of [home, fakeHome, cwd]) mkdirSync(dir, { recursive: true });

  const sessionId = randomUUID();
  const projectDir = claudeProjectDir(cwd, claudeProjectsRoot(fakeHome));
  mkdirSync(projectDir, { recursive: true });
  const sessionFile = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(sessionFile, userRecord(sessionId, cwd, 'u1', 'seeded question 6467') + assistantRecord(sessionId, cwd, 'a1', 'u1', 'seeded answer 6467'));
  const subagentsDir = join(projectDir, sessionId, 'subagents');
  mkdirSync(subagentsDir, { recursive: true });
  for (let i = 0; i < SUBAGENT_COUNT; i += 1) writeSubagent(subagentsDir, `a${i}`, sessionId, cwd, SUBAGENT_BYTES);

  // Seed the row with the server's own write path, in this home, before the first boot.
  process.env.OVERDECK_HOME = home;
  const { createConversation } = await import('../../../lib/overdeck/conversations.js');
  const { getOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
  createConversation({ name: CONVERSATION, tmuxSession: CONVERSATION, cwd, claudeSessionId: sessionId, harness: 'claude-code', title: 'PAN-6467 reload feed' });
  getOverdeckDatabase().prepare('UPDATE conversations SET last_attached_at = ? WHERE name = ?').run(Date.now() + 3_600_000, CONVERSATION);

  const env = { HOME: fakeHome };
  dashboard = await startIsolatedDashboard({ home, env });
  const { port } = dashboard;

  const rows = await (await fetch(`${dashboard.baseUrl}/api/conversations`)).json() as unknown;
  const list = (Array.isArray(rows) ? rows : (rows as { conversations?: unknown[] }).conversations ?? []) as Array<{ id: number; name: string }>;
  const row = list.find((entry) => entry.name === CONVERSATION);
  expect(row, `seeded conversation ${CONVERSATION} is listed`).toBeDefined();

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${dashboard.baseUrl}/conv/${row!.id}`);
    await expect(page.getByText('seeded answer 6467')).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => logLines(home, `[conv-stream] open ${CONVERSATION} `).length, { timeout: 15_000 }).toBeGreaterThan(0);

    await dashboard.stop({ keepHome: true });
    const opensBefore = logLines(home, `[conv-stream] open ${CONVERSATION} `).length;
    dashboard = await startIsolatedDashboard({ home, port, env });

    // The tab re-subscribed and the new server sent its first event.
    await expect.poll(() => logLines(home, `[conv-stream] open ${CONVERSATION} `).length, { timeout: 60_000 }).toBeGreaterThan(opensBefore);

    appendFileSync(sessionFile, userRecord(sessionId, cwd, 'u2', 'appended after restart 6467'));
    await expect(page.getByText('appended after restart 6467')).toBeVisible({ timeout: 15_000 });
  } finally {
    // eslint-disable-next-line no-console
    console.log([
      ...logLines(home, '[ws-rpc] subscribeConversationMessages invoked'),
      ...logLines(home, '[conv-stream]'),
    ].join('\n'));
    await context.close();
  }
});
