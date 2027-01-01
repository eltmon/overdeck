// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8212: real jobs for an external agent that does one at a time, in an isolated dashboard, at desktop and phone width. The agent
 * is a small server of this test, and it works on a task until the test says that it is done. Nothing real is asked and no agent of
 * Overdeck starts. An isolated dashboard is a peer and leaves the line alone, so the real drain runs in this process, in the same
 * home. Only the offline state is stubbed.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Page } from '@playwright/test';
import { sessionFilePath } from '../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

let dashboard: IsolatedDashboard;
let fakeHome: string;
let agent: Server;
let agentId: string;
let stopDrain: (() => unknown) | undefined;
/** What the agent got, in order. A task is done once its brief is in `done`. */
const briefs: string[] = [];
const done = new Set<string>();

async function startAgent(): Promise<string> {
  agent = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => { text += String(chunk); });
    request.on('end', () => {
      const reply = (body: unknown) => void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (request.url!.endsWith('agent-card.json')) return reply({ name: 'phone', supportedInterfaces: [{ url: `${origin}/phone`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] });
      if (request.url!.endsWith('/message:send')) {
        briefs.push((JSON.parse(text) as { message: { parts: Array<{ text: string }> } }).message.parts[0]!.text.split('\n')[0]!);
        return reply({ task: { id: `task-${briefs.length}`, contextId: 'c', status: { state: 'TASK_STATE_WORKING' } } });
      }
      const index = Number(/task-(\d+)/.exec(request.url!)?.[1] ?? 0);
      const state = request.url!.includes('cancel') ? 'CANCELED' : done.has(briefs[index - 1] ?? '') ? 'COMPLETED' : 'WORKING';
      return reply({ id: `task-${index}`, contextId: 'c', status: { state: `TASK_STATE_${state}` }, artifacts: [{ artifactId: 'a', parts: [{ text: 'It works.' }] }] });
    });
  });
  await new Promise<void>((resolve) => agent.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(agent.address() as AddressInfo).port}`;
  return `${origin}/phone`;
}

/** The request of `pan worker run --a2a`, also in a conversation. */
async function ask(prompt: string, conversation?: string): Promise<{ id: string; queue?: { position: number } }> {
  const response = await fetch(`${dashboard.baseUrl}/api/workers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': readFileSync(join(dashboard.home, 'internal-token'), 'utf8').trim(), origin: dashboard.baseUrl },
    body: JSON.stringify({ issueId: 'SHOP-1', prompt, a2a: agentId, ...(conversation ? { parentId: `conv-${conversation}` } : {}) }),
  });
  const body = await response.json() as { id: string; queue?: { position: number } };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), 'pan-8212-uat-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'pan-8212-home-'));
  const path = join(home, 'shop');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { shop: { name: 'Shop', path, issue_prefix: 'SHOP' } } }));
  const cardUrl = await startAgent();
  dashboard = await startIsolatedDashboard({ home, env: { HOME: fakeHome } });
  process.env['OVERDECK_HOME'] = home;
  agentId = (await (await import('../../../lib/fleet/client-register.js')).registerClient({ cardUrl, gateway: null, privateHost: true })).agent.id;
  const drain = (await import('../../../lib/fleet/queue-drain.js')).drainQueue({ mayStart: async () => null, again: async () => ({ confirm: async () => {} }) });
  drain.start();
  stopDrain = drain.stop;
  const db = new DatabaseSync(join(home, 'overdeck.db'), { timeout: 5_000 });
  const now = Date.now();
  for (const name of ['desktop', 'phone']) {
    const session = randomUUID();
    const transcript = join(fakeHome, relative(homedir(), sessionFilePath(home, session)));
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', isSidechain: false, uuid: `message-${name}`, timestamp: new Date(now).toISOString(), message: { role: 'user', content: 'Test two screens on a phone.' } })}\n`);
    db.prepare(`INSERT INTO conversations (id, name, title, cwd, created_at, ended_at, status, harness, model, tmux_session, started_by)
      VALUES (?, ?, ?, ?, ?, ?, 'ended', 'claude-code', 'claude-opus-5-6', ?, 'operator')`).run(name, name, name, home, now, now, `conv-${name}`);
    db.prepare('INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, ?, ?, ?)').run(name, 'claude-code', session, now);
  }
  db.close();
});
test.afterAll(async () => {
  await stopDrain?.();
  await (await import('../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  await dashboard?.stop();
  agent?.closeAllConnections();
  agent?.close();
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true });
});
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const fetched = await fetchForRoute(route, (response) => response.json() as Promise<object>);
    if (!fetched) return;
    await route.fulfill({ response: fetched.response, json: { ...fetched.body, experimental: { experimentalFeatures: true } } });
  });
});
test.afterEach(async ({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

const waiting = (page: Page) => page.locator('[data-component="waiting-job"]');
const open = (page: Page, path: string) => page.goto(`${dashboard.baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`a conversation shows its waiting jobs, and the keyboard cancels one (${name})`, async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.setViewportSize(size);
    const running = `Hold the phone, ${name}.`;
    expect((await ask(running)).queue).toBeUndefined();
    await ask(`Private work of somebody else, ${name}.`);
    const [first, second] = [`Test the sign-in, ${name}.`, `Test the settings, ${name}.`];
    expect((await ask(first, name)).queue).toMatchObject({ position: 2 });
    await ask(second, name);

    await open(page, `/conv/${name}`);
    await expect(waiting(page)).toHaveCount(2, { timeout: 20_000 });
    await expect(waiting(page).nth(0)).toContainText(`${first}Number 2 in line for ${agentId}, 1 of 1 at work. It waits until`);
    await expect(page.locator('body')).not.toContainText('Private work of somebody else');
    const cancel = page.getByRole('button', { name: `Cancel: ${first}` });
    await expect(cancel).toBeInViewport();
    if (name === 'phone') expect((await cancel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('conversation.png') });

    await cancel.press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel the delegation' }).press('Enter');
    await expect(waiting(page)).toHaveCount(1);
    await expect(page.getByRole('group', { name: 'Waiting work' })).toBeFocused();
    await expect(waiting(page)).toContainText(`${second}Number 2 in line`);

    await page.route('**/api/agent-directory/log**', (route) => route.abort());
    await expect(page.getByText('This may have changed. Overdeck cannot be reached.')).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/agent-directory/log**');
    await expect(page.getByText('This may have changed.')).toHaveCount(0, { timeout: 15_000 });
    await page.getByRole('button', { name: `Cancel: ${second}` }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel the delegation' }).press('Enter');
    await expect(waiting(page)).toHaveCount(0);

    // The end of the one at work starts the next, and nobody has pressed anything.
    await open(page, '/agents?view=log');
    const row = (summary: string) => page.locator('[data-component="delegation-row"]').filter({ hasText: summary });
    const next = row(`Private work of somebody else, ${name}.`);
    await expect(next).toContainText('Waiting, number 1 in line', { timeout: 15_000 });
    await expect(row(first)).toContainText('Canceled');
    await next.getByRole('button', { expanded: false }).press('Enter');
    await expect(next).toContainText(`Next in line for ${agentId}, 1 of 1 at work.`);
    await next.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('log-waiting.png') });
    done.add(running);
    await expect(next.locator('[data-component="delegation-state"]')).toHaveText('Running', { timeout: 30_000 });
    await expect(row(running)).toContainText('Done');
    await expect(next).toContainText('in line, then it started');
    expect(briefs).not.toContain(first);
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('log-started.png') });
    done.add(`Private work of somebody else, ${name}.`);
    await expect(next.locator('[data-component="delegation-state"]')).toHaveText('Done', { timeout: 30_000 });
  });

  test(`the operator sets a limit with the keyboard, and the history says so (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await open(page, '/agents?view=capabilities');
    const row = page.locator('[data-component="target-row"]').filter({ hasText: agentId });
    await row.getByRole('button', { expanded: false }).press('Enter', { timeout: 15_000 });
    await expect(row).toContainText('Other computers that use this agent are not counted.');
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('limit.png') });
    await row.getByRole('button', { name: 'Change the limit' }).press('Enter');
    const field = row.getByLabel('Jobs at once');
    await expect(field).toBeFocused();
    await field.fill('101');
    await field.press('Enter');
    await expect(row.getByRole('form')).toBeVisible();
    await field.fill('2');
    await row.getByLabel('Longest wait, in minutes').fill('30');
    await row.scrollIntoViewIfNeeded();
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('edit.png') });
    await field.press('Enter');
    await expect(row).toContainText('2 at most. 0 at work.');
    await expect(row.getByRole('button', { name: 'Change the limit' })).toBeFocused();
    await row.getByRole('button', { name: 'History' }).press('Enter');
    await expect(row.getByRole('list', { name: `Limits of ${agentId}` })).toContainText('2 at once, 30 minutes at most');
    await page.screenshot({ path: info.outputPath('history.png') });

    // Back to the standard, for the next width.
    await row.getByRole('button', { name: 'Change the limit' }).press('Enter');
    await field.fill('');
    await field.press('Enter');
    await expect(row).toContainText('1 at most. 0 at work.');
  });
}
