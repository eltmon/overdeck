// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8208: why an agent got the work, in a real conversation and in the log of an isolated dashboard, at desktop
 * and phone width. The refusals go through the real worker door. The two starts are copies with another decision,
 * because a real one would start an agent. Only the offline and the private state are stubbed.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Page } from '@playwright/test';
import { sessionFilePath } from '../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

const TASKS = ['desktop', 'phone'].map((name) => `Look at the app, ${name}.`);
let dashboard: IsolatedDashboard;
let db: DatabaseSync;
let worker: string;
let fakeHome: string;

const headers = () => ({ 'content-type': 'application/json', 'x-overdeck-internal-token': readFileSync(join(dashboard.home, 'internal-token'), 'utf8').trim(), origin: dashboard.baseUrl });
/** The request of `pan worker run --target … --capability mobile-qa` in the conversation `name`. */
const ask = async (name: string, prompt: string) => {
  const response = await fetch(`${dashboard.baseUrl}/api/workers`, { method: 'POST', headers: headers(), body: JSON.stringify({ issueId: 'NOPE-1', prompt, parentId: `conv-${name}`, target: worker, capabilities: ['mobile-qa'] }) });
  return { status: response.status, ...(await response.json() as { code?: string; delegationId: string }) };
};

test.beforeAll(async () => {
  test.setTimeout(180_000);
  fakeHome = mkdtempSync(join(tmpdir(), 'pan-8208-'));
  dashboard = await startIsolatedDashboard({ env: { HOME: fakeHome } });
  const { targets } = await (await fetch(`${dashboard.baseUrl}/api/agent-directory/targets`, { headers: headers() })).json() as { targets: Array<{ id: string; name: string }> };
  worker = targets.find(({ name }) => name === 'worker')!.id;
  db = new DatabaseSync(join(dashboard.home, 'overdeck.db'), { timeout: 5_000 });
  const now = Date.now();
  for (const name of ['matched', 'described', 'refused-desktop', 'refused-phone', 'quiet']) {
    const session = randomUUID();
    // The path the server computes, under its HOME instead of this process's.
    const transcript = join(fakeHome, relative(homedir(), sessionFilePath(dashboard.home, session)));
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', isSidechain: false, uuid: `message-${name}`, timestamp: new Date(now).toISOString(), message: { role: 'user', content: 'Look at the app on a phone.' } })}\n`);
    db.prepare(`INSERT INTO conversations (id, name, title, cwd, created_at, ended_at, status, harness, model, tmux_session, started_by)
      VALUES (?, ?, ?, ?, ?, ?, 'ended', 'claude-code', 'claude-opus-5-6', ?, 'operator')`).run(name, name, name, dashboard.home, now, now, `conv-${name}`);
    db.prepare('INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, ?, ?, ?)').run(name, 'claude-code', session, now);
  }
  const { delegationId } = await ask('matched', 'Look at the app.');
  for (const [name, change] of [
    ['matched', { rule: 'only-match', policyVersion: 4, tags: ['mobile-qa', 'screenshots'], target: { id: 'a2a/phone', label: 'phone' }, missing: [], reason: 'It has mobile-qa, screenshots, and no other agent that has this can take the work.' }],
    ['described', { rule: 'by-description', tags: [], target: { id: 'a2a/phone', label: 'phone' }, missing: [], reason: 'The caller chose it by its description. No capability was required.' }],
  ] as const) {
    db.prepare('CREATE TEMP TABLE one AS SELECT * FROM delegation_log WHERE id = ?').run(delegationId);
    db.prepare(`UPDATE one SET id = ?, fingerprint = ?, caller_id = ?, state = 'running', outcome = NULL, reason = NULL, ended_at = NULL, started_at = requested_at, worker_id = ?, route = 'a2a',
      target_kind = 'a2a', target_id = 'phone', target_label = 'phone', capabilities = ?, selection = json_set(selection, '$.kind', ?, '$.match', json_patch(json_extract(selection, '$.match'), ?))`)
      .run(`dlg_${name}`, name, `conv-${name}`, `agent-nope-1-worker-${name}`, JSON.stringify(change.tags), change.tags.length > 0 ? 'matched' : 'override', JSON.stringify(change));
    db.prepare('INSERT INTO delegation_log SELECT * FROM one').run();
    db.prepare('DROP TABLE one').run();
  }
  db.prepare('DELETE FROM delegation_log WHERE id = ?').run(delegationId);
});
test.afterAll(async () => {
  db?.close();
  await dashboard?.stop();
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

const conversation = (page: Page, name: string) => page.goto(`${dashboard.baseUrl}/conv/${name}`, { waitUntil: 'domcontentloaded' });
const line = (page: Page) => page.locator('[data-component="explain-match"]');
const opened = (page: Page) => page.getByRole('region', { name: 'The delegation you opened' });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

for (const [index, [name, size]] of ([['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const).entries()) {
  test(`the line of a matched job opens its decision with the keyboard (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await conversation(page, 'matched');
    await expect(line(page)).toContainText('Given to phone, matched on mobile-qa, screenshots.', { timeout: 20_000 });
    const why = line(page).getByRole('link', { name: 'Why: Look at the app.' });
    await expect(why).toBeInViewport();
    if (name === 'phone') expect((await why.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('line.png') });
    await why.focus();
    await page.keyboard.press('Enter');
    await expect(opened(page)).toContainText('only-match, version 2. Fleet policy version 4', { timeout: 15_000 });
    await expect(opened(page)).toContainText('Matched on mobile-qa, screenshots');
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('decision.png') });
    await opened(page).getByRole('button', { name: 'Close' }).press('Enter');
    await expect(opened(page)).toHaveCount(0);
  });

  test(`a choice by description claims no match, and a conversation without a delegation has no line (${name})`, async ({ page }) => {
    await page.setViewportSize(size);
    await conversation(page, 'described');
    await expect(line(page)).toContainText('Given to phone, chosen by its description. No capability was required.', { timeout: 20_000 });
    const read = page.waitForResponse((response) => response.url().includes('callerId=conv-quiet'));
    await conversation(page, 'quiet');
    await read;
    await expect(page.getByText('Look at the app on a phone.').first()).toBeVisible({ timeout: 20_000 });
    await expect(line(page)).toHaveCount(0);
  });

  test(`the operator allows one refused job, and only that one passes (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    const caller = `refused-${name}`;
    const first = await ask(caller, TASKS[index]!);
    expect(first).toMatchObject({ status: 409, code: 'capability-mismatch' });
    await conversation(page, caller);
    await expect(line(page)).toContainText('Not started: worker lacks mobile-qa.', { timeout: 20_000 });
    await line(page).getByRole('link').press('Enter');
    const group = opened(page).getByRole('group', { name: 'Allow this one job' });
    await expect(group).toContainText('You can allow this one job.', { timeout: 15_000 });
    await group.getByLabel('Reason').fill('It can use the emulator.');
    await group.scrollIntoViewIfNeeded();
    await noSideScroll(page);
    await page.screenshot({ path: info.outputPath('allow.png') });
    await page.keyboard.press('Enter');
    await expect(group.getByRole('status')).toContainText('It starts when exactly the same request comes again. Reason: It can use the emulator.');
    await expect(group).toBeFocused();
    await page.screenshot({ path: info.outputPath('allowed.png') });

    expect(await ask(caller, 'Another job.')).toMatchObject({ code: 'capability-mismatch' });
    // It passes the match, and then nobody registered the project, so nothing starts.
    const again = await ask(caller, TASKS[index]!);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.code).not.toBe('capability-mismatch');
    const { selection } = db.prepare('SELECT selection FROM delegation_log WHERE id = ?').get(first.delegationId) as { selection: string };
    expect(JSON.parse(selection)).toMatchObject({ match: { rule: 'operator-exception', exception: { reason: 'It can use the emulator.' } }, earlier: [{ match: { rule: null } }] });
  });

  test(`offline and private each say what they are, without a name (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.route('**/api/agent-directory/log**', (route) => route.abort());
    await page.goto(`${dashboard.baseUrl}/agents?view=log&delegation=dlg_matched`, { waitUntil: 'domcontentloaded' });
    await expect(opened(page).getByRole('alert')).toContainText('The delegation could not be loaded.', { timeout: 15_000 });
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/agent-directory/log**');
    await opened(page).getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(opened(page)).toContainText('Matched on mobile-qa, screenshots');

    await page.route('**/api/agent-directory/log**', (route) => route.fulfill({ status: 403, json: { code: 'not-allowed', error: 'phone' } }));
    const refused = page.waitForResponse((response) => response.url().includes('callerId=conv-matched'));
    await conversation(page, 'matched');
    await refused;
    await expect(page.getByText('Look at the app on a phone.').first()).toBeVisible({ timeout: 20_000 });
    await expect(line(page)).toHaveCount(0);
  });
}
