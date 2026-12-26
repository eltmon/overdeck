/**
 * PAN-6365 WI-5: send a bot a task from the Bots page, report it as the bot, and see the report
 * in the bot's task list.
 *
 * `npm run build` first: the fixture serves the *built* frontend out of `dist` and runs the *built*
 * server.
 *
 * Isolated only: the dashboard runs on a throwaway `OVERDECK_HOME` and an OS-assigned port, in its
 * own browser context; nothing here reaches the operator's live dashboard. The bot is a headless
 * sign-in made with `POST /api/mcp-oauth/issue` (what `pan mcp oauth issue` calls), so it shows in
 * the xAI API row. It reports through the real MCP endpoint (`POST /mcp`, tool `report_bot_task`)
 * with its own OAuth access token.
 *
 * The spec waits on the send's answer and on the list reads that carry the task, never on a
 * fixed budget (PAN-7016).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page, type Response } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { nextResponse } from './fixtures/next-response.js';

const SHOT_DIR = 'test-results/pan-6365';
const TASK_TEXT = 'Post the demo video';
const REPORT_TEXT = 'Posted to YouTube.';
const REPORT_LINK = 'https://youtu.be/uat-demo';

let dashboard: IsolatedDashboard | null = null;
let internalToken = '';

test.setTimeout(180_000);

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  // The server reads the token file first; the env value only seeds a missing file (PAN-4628).
  const tokenPath = join(dashboard.home, 'internal-token');
  internalToken = existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8').trim() : (process.env.OVERDECK_INTERNAL_TOKEN ?? '');
});

test.afterAll(async () => {
  await dashboard?.stop();
  dashboard = null;
});

function asInternal(): Record<string, string> {
  return { 'Content-Type': 'application/json', 'x-overdeck-internal-token': internalToken };
}

/** The JSON-RPC message of a streamable-HTTP MCP answer, sent either as JSON or as one SSE event. */
function rpcMessage(contentType: string, text: string): { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: unknown } {
  if (contentType.includes('text/event-stream')) {
    const data = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
    return JSON.parse(data);
  }
  return JSON.parse(text);
}

/** A `GET /api/bot-tasks` answer whose task list holds TASK_TEXT with `status` (PAN-7016). */
function listReadWith(page: Page, status: string): Promise<Response> {
  return nextResponse(
    page,
    (request) => request.method() === 'GET' && new URL(request.url()).pathname === '/api/bot-tasks',
    async (response) => {
      const body = await response.json().catch(() => null) as { tasks?: Array<{ text: string; status: string }> } | null;
      return body?.tasks?.some((task) => task.text === TASK_TEXT && task.status === status) ?? false;
    },
  );
}

test('a task sent from the Bots page shows Queued, then Done with the bot report', async ({ browser }) => {
  const baseUrl = dashboard!.baseUrl;

  const issued = await fetch(`${baseUrl}/api/mcp-oauth/issue`, {
    method: 'POST',
    headers: asInternal(),
    body: JSON.stringify({ name: 'UAT bot', level: 'message' }),
  });
  expect(issued.status).toBe(201);
  const { clientId, access_token: accessToken } = await issued.json() as { clientId: string; access_token: string };
  expect(clientId).toMatch(/^odc_/);

  const context = await browser.newContext();
  const page = await context.newPage();
  // PAN-7016: the row renders "Manage" only once a sign-ins read carries this client; the row
  // itself is static, so its own visibility proves nothing about that.
  const signedIn = nextResponse(
    page,
    (request) => request.method() === 'GET' && new URL(request.url()).pathname === '/api/mcp-oauth/sign-ins',
    async (response) => (await response.text()).includes(clientId),
  );
  await page.goto(`${baseUrl}/bots`, { waitUntil: 'domcontentloaded' });

  const row = page.locator('[data-testid="bot-row-xai-api"]');
  await expect(row).toBeVisible({ timeout: 30_000 });
  await signedIn;
  await row.getByRole('button', { name: 'Manage xAI API' }).click();
  await row.getByRole('button', { name: 'Send a task to UAT bot' }).click();

  const dialog = page.getByRole('dialog', { name: 'Send a task to UAT bot' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Task').fill(TASK_TEXT);
  // The dialog closes on the send's 201; a refusal keeps it open with an alert, so read the answer first.
  const sendAnswer = nextResponse(page, (request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/bot-tasks');
  const queuedRead = listReadWith(page, 'queued');
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  const sent = await sendAnswer;
  expect(sent.status(), await sent.text()).toBe(201);
  await expect(dialog).toHaveCount(0);

  // The list mounts after the send; its first read with the task renders the Queued row.
  await queuedRead;
  const queued = row.locator('[data-testid="bot-task-row"][data-status="queued"]');
  await expect(queued).toBeVisible();
  await expect(queued).toContainText('Queued');
  await expect(queued).toContainText(TASK_TEXT);
  mkdirSync(SHOT_DIR, { recursive: true });
  await row.screenshot({ path: join(SHOT_DIR, 'queued.png') });

  const listed = await fetch(`${baseUrl}/api/bot-tasks?bot=${encodeURIComponent(clientId)}`, { headers: asInternal() });
  expect(listed.status).toBe(200);
  const { tasks } = await listed.json() as { tasks: Array<{ id: string; text: string }> };
  expect(tasks[0]?.text).toBe(TASK_TEXT);
  const taskId = tasks[0]!.id;

  const doneRead = listReadWith(page, 'done');
  const reported = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'report_bot_task', arguments: { taskId, status: 'done', text: REPORT_TEXT, links: [REPORT_LINK] } },
    }),
  });
  const reportText = await reported.text();
  expect(reported.status, reportText).toBe(200);
  const message = rpcMessage(reported.headers.get('content-type') ?? '', reportText);
  expect(message.error, reportText).toBeUndefined();
  expect(message.result?.isError, reportText).not.toBe(true);

  // The list polls every 5 s while open; wait for the read that carries the report.
  await doneRead;
  const done = row.locator('[data-testid="bot-task-row"][data-status="done"]');
  await expect(done).toBeVisible();
  await expect(done).toContainText('Done');
  await expect(done.getByTestId('bot-task-report')).toHaveText(REPORT_TEXT);
  const link = done.getByRole('link', { name: REPORT_LINK });
  await expect(link).toHaveAttribute('href', REPORT_LINK);
  await expect(link).toHaveAttribute('rel', 'noreferrer noopener');
  await row.screenshot({ path: join(SHOT_DIR, 'done.png') });

  await context.close();
});
