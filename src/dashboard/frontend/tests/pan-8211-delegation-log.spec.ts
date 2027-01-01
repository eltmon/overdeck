// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8211: the delegation log on the real Agents page, at desktop and phone width. The refused request
 * goes through the real worker door of an isolated dashboard. The other rows are copies of it, because
 * a real one would start an agent. Only the offline and the private state are stubbed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

const HOUR = 3_600_000;
let dashboard: IsolatedDashboard;
let db: DatabaseSync;

/** A copy of the refused row, with other values. */
function copy(id: string, values: Record<string, string | number | null>): void {
  db.prepare(`CREATE TEMP TABLE one AS SELECT * FROM delegation_log WHERE state = 'ended' AND outcome = 'refused' LIMIT 1`).run();
  const row: Record<string, string | number | null> = { id, fingerprint: id, caller_kind: 'agent', caller_id: 'agent-pan-1', caller_label: 'work', reason: null, revision: 1, ...values };
  db.prepare(`UPDATE one SET ${Object.keys(row).map((name) => `${name} = ?`).join(', ')}`).run(...Object.values(row));
  db.prepare('INSERT OR REPLACE INTO delegation_log SELECT * FROM one').run();
  db.prepare('DROP TABLE one').run();
}

const waiting = (id: string, summary: string) => copy(id, { state: 'queued', outcome: null, ended_at: null, summary, requested_at: Date.now(), queued_at: Date.now() });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  dashboard = await startIsolatedDashboard();
  const token = readFileSync(join(dashboard.home, 'internal-token'), 'utf8').trim();
  const refused = await fetch(`${dashboard.baseUrl}/api/workers`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': token, origin: dashboard.baseUrl },
    body: JSON.stringify({ issueId: 'NOPE-1', prompt: 'Ask for work in a project that nobody registered.', model: 'glm-5.4' }),
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  db = new DatabaseSync(join(dashboard.home, 'overdeck.db'), { timeout: 5_000 });

  const start = Date.now() - 5 * HOUR;
  for (let n = 1; n <= 3; n += 1) {
    const at = start + n * 60_000;
    copy(`dlg_done_${n}`, {
      state: 'ended', outcome: n === 3 ? 'failed' : 'completed', worker_id: `agent-pan-1-worker-${n}`, caller_model: 'claude-opus-5', target_model: 'glm-5.4',
      project_key: 'render', capabilities: '["docker"]', summary: `Run test file ${n}.`, requested_at: at, started_at: at, ended_at: at + 90_000,
    });
    db.prepare('INSERT INTO cost_events (ts, agent_id, model, input, output, cache_read, cache_write, cost, cost_basis) VALUES (?, ?, ?, 100000, 5000, 0, 0, 0.16, ?)').run(at + 1_000, `agent-pan-1-worker-${n}`, 'glm-5.4', 'reported');
  }
  for (let n = 1; n <= 6; n += 1) {
    const at = Date.now() - (10 + n) * 24 * HOUR;
    copy(`dlg_desk_${n}`, {
      state: 'ended', outcome: 'completed', route: 'machine', worker_id: `agent-pan-2-worker-${n}`, caller_id: 'agent-pan-2-review', caller_label: 'review',
      target_kind: 'machine', target_id: 'env-desk', target_label: 'desk', project_key: 'render', capabilities: '["gpu"]', summary: `Render take ${n}.`, requested_at: at, started_at: at, ended_at: at + 600_000,
    });
  }
});
test.afterAll(async () => {
  db?.close();
  await dashboard?.stop();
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

const log = (page: Page) => page.locator('[data-component="delegation-log"]');
const open = (page: Page, query = '') => page.goto(`${dashboard.baseUrl}/agents?view=log${query}`, { waitUntil: 'domcontentloaded' });
/** On a narrow page the tables are closed at first. */
const openTable = async (page: Page, title: string) => {
  const button = log(page).getByRole('button', { name: new RegExp(`^${title} · \\d+$`) });
  await expect(log(page).getByRole('heading', { name: 'Delegations' })).toBeVisible({ timeout: 15_000 });
  if (await button.isVisible() && await button.getAttribute('aria-expanded') === 'false') await button.press('Enter');
};
const topPair = (page: Page) => log(page).getByRole('table', { name: 'Common pairings' }).getByRole('row').nth(1);
const row = (page: Page, summary: string) => log(page).locator('[data-component="delegation-row"]').filter({ hasText: summary });

/** The top of each row, by its first words. */
const tops = (page: Page) => log(page).locator('[data-component="delegation-row"]').evaluateAll((rows) =>
  rows.map((element) => [element.querySelector('button')!.textContent!.slice(0, 24), element.getBoundingClientRect().top] as const));
type Tops = Awaited<ReturnType<typeof tops>>;
/** What stands more than half a pixel away from where it stood. */
const moved = (before: Tops, after: Tops) => before.filter(([row, top]) => !after.some(([other, now]) => other === row && Math.abs(now - top) <= 0.5));

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`the top pair changes with the time, and every unknown says so (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    // One project: the other tests add delegations to none.
    await open(page, '&logProject=render');
    await openTable(page, 'Common pairings');
    await expect(topPair(page)).toContainText('work → glm-5.4');
    await expect(topPair(page)).toContainText('33%');
    await expect(topPair(page)).toContainText('1 of 3');
    await expect(topPair(page)).toContainText('Estimate: about');
    // On a phone the table stays open.
    await log(page).getByLabel('Time').selectOption('30');
    await expect(topPair(page)).toContainText('review → desk');
    await expect(topPair(page)).toContainText('Unavailable');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath('numbers.png') });

    await log(page).getByLabel('Asked by').selectOption('agent-pan-2-review');
    await expect(row(page, 'Run test file 1.')).toHaveCount(0);
    const link = log(page).getByRole('link', { name: 'Export as JSONL' });
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    const lines = readFileSync(await download.path(), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as { caller: { label: string } });
    expect(lines.map(({ caller }) => caller.label)).toEqual(Array(6).fill('review'));
  });

  test(`a refused request says why (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await open(page);
    const refused = row(page, 'Ask for work in a project that nobody registered.');
    await expect(refused).toContainText('Refused by Overdeck', { timeout: 15_000 });
    await refused.getByRole('button').click();
    await expect(refused).toContainText('No worker started');
    await expect(refused.getByText('Reason', { exact: true })).toBeVisible();
    await refused.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('refused.png') });
  });

  test(`the keyboard cancels a waiting delegation, and a reload shows the same end (${name})`, async ({ page }, info) => {
    const summary = `Wait for a place, ${name}.`;
    waiting(`dlg_wait_${name}`, summary);
    await page.setViewportSize(size);
    await open(page);
    await expect(row(page, summary)).toContainText('Waiting, number 1 in line', { timeout: 15_000 });
    const cancel = log(page).getByRole('button', { name: `Cancel: ${summary}` });
    if (name === 'phone') expect((await cancel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await cancel.focus();
    await page.keyboard.press('Enter');
    const question = page.getByRole('alertdialog');
    await expect(question).toContainText(summary);
    await expect(question.getByRole('button', { name: 'Keep it' })).toBeFocused();
    await page.screenshot({ path: info.outputPath('question.png'), animations: 'disabled' });
    await page.keyboard.press('Enter');
    await expect(cancel).toBeFocused();
    const before = await tops(page);
    await page.keyboard.press('Enter');
    await question.getByRole('button', { name: 'Cancel the delegation' }).press('Enter');
    await expect(page.getByText('Canceled. Nothing was started.')).toBeInViewport();
    await expect(cancel).toHaveCount(0);
    expect(moved(before, await tops(page))).toEqual([]);
    await expect(row(page, summary).getByRole('button')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(row(page, summary)).toContainText('No worker started');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(row(page, summary).locator('[data-component="delegation-state"]')).toHaveText('Canceled', { timeout: 15_000 });
    await expect(cancel).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('canceled.png') });
  });

  test(`empty, offline and private each say what they are (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await open(page, '&askedBy=nobody');
    await expect(log(page)).toContainText('No delegations here.', { timeout: 15_000 });
    await page.screenshot({ path: info.outputPath('empty.png') });

    await page.route('**/api/agent-directory/log**', (route) => route.abort());
    await open(page);
    await expect(log(page).getByRole('alert')).toContainText('The delegations could not be loaded.', { timeout: 15_000 });
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/agent-directory/log**');
    await log(page).getByRole('button', { name: 'Try again' }).press('Enter');
    await openTable(page, 'Common pairings');
    await expect(topPair(page)).toContainText('work → glm-5.4');

    await page.route('**/api/agent-directory/log**', (route) => route.fulfill({ status: 403, json: { code: 'not-allowed', error: 'A private task.' } }));
    await open(page);
    await expect(log(page)).toHaveText('The delegation log is private. Ask the person who runs this Overdeck.', { timeout: 15_000 });
  });

  test(`the rows keep their place, whichever answer comes last (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    let numbers = () => {};
    const held = new Promise<void>((resolve) => { numbers = resolve; });
    await page.route('**/api/agent-directory/log/summary**', async (route) => { await held; await route.fallback(); });
    const rowsRead = page.waitForResponse((response) => /\/agent-directory\/log(\?|$)/.test(response.url()));
    await open(page);
    await rowsRead;
    await expect(log(page)).toContainText('Loading the delegations…');
    await expect(row(page, 'Run test file 1.')).toHaveCount(0);
    numbers();
    await expect(row(page, 'Run test file 1.')).toBeVisible({ timeout: 15_000 });
    // The list is near on a phone.
    if (name === 'phone') expect((await log(page).getByRole('heading', { name: 'Delegations' }).boundingBox())!.y).toBeLessThan(size.height);
    await page.screenshot({ path: info.outputPath('list.png') });

    // With the mouse on a row: three new delegations.
    await row(page, 'Run test file 1.').scrollIntoViewIfNeeded();
    await row(page, 'Run test file 1.').hover();
    const before = await tops(page);
    for (const n of [1, 2, 3]) copy(`dlg_new_${name}_${n}`, { summary: `New on ${name}, ${n}.`, requested_at: Date.now() + n });
    await expect(log(page).getByRole('button', { name: '3 changes · Show' })).toBeVisible({ timeout: 15_000 });
    expect(moved(before, await tops(page))).toEqual([]);
    await log(page).getByRole('button', { name: '3 changes · Show' }).click();
    await expect(row(page, `New on ${name}, 3.`)).toBeVisible();
  });

  test(`numbers that fail do not hide the rows, and come back without a push (${name})`, async ({ page }) => {
    await page.setViewportSize(size);
    let fails = true;
    await page.clock.install();
    await page.route('**/api/agent-directory/log/summary**', (route) => (fails ? route.fulfill({ status: 500, json: {} }) : route.fallback()));
    await open(page);
    await expect(log(page).getByRole('alert')).toHaveText('The numbers could not be loaded. Try again', { timeout: 15_000 });
    const before = await tops(page);
    expect(before.length).toBeGreaterThan(0);
    fails = false;
    await page.clock.runFor(16_000);
    await expect(log(page).getByRole('alert')).toHaveText('The numbers are here now. Show', { timeout: 15_000 });
    expect(moved(before, await tops(page))).toEqual([]);
    await log(page).getByRole('button', { name: 'Show', exact: true }).click();
    await openTable(page, 'Capabilities');
    await expect(log(page).getByRole('table', { name: 'Capabilities' })).toContainText('docker');
  });

  for (const way of ['another time', 'Try again'] as const) {
    test(`${way} by mouse shows the numbers when they come last, and nothing moves when the mouse leaves (${name})`, async ({ page }) => {
      await page.setViewportSize(size);
      let fails = way === 'Try again';
      let numbers = Promise.resolve();
      await page.route('**/api/agent-directory/log/summary**', async (route) => {
        await numbers;
        await (fails ? route.fulfill({ status: 500, json: {} }) : route.fallback());
      });
      await open(page, '&logProject=render');
      await expect(row(page, 'Run test file 1.')).toBeVisible({ timeout: 15_000 });
      fails = false;
      let give = () => {};
      numbers = new Promise<void>((resolve) => { give = resolve; });
      if (way === 'Try again') await log(page).getByRole('button', { name: 'Try again' }).click();
      else {
        await log(page).getByLabel('Time').hover();
        const rowsRead = page.waitForResponse((response) => /\/agent-directory\/log\?.*windowHours=720/.test(response.url()));
        await log(page).getByLabel('Time').selectOption('30');
        await rowsRead;
        await expect(row(page, 'Render take 1.')).toHaveCount(0);
      }
      give();
      await expect(log(page).getByRole('alert')).toHaveCount(0);
      await openTable(page, 'Common pairings');
      await expect(topPair(page)).toContainText(way === 'Try again' ? 'work → glm-5.4' : 'review → desk');
      const before = await tops(page);
      await page.mouse.move(size.width / 2, 2);
      // The page looks once a second whether somebody is still there.
      await page.waitForTimeout(1_500);
      expect(moved(before, await tops(page))).toEqual([]);
    });
  }

  test(`the top bar names all five views and keeps everything inside (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    const heights: number[] = [];
    for (const [view, label] of [['live', 'Live'], ['history', 'History'], ['log', 'Delegations'], ['capabilities', 'Capabilities'], ['policy', 'Policy']]) {
      await page.goto(`${dashboard.baseUrl}/agents?view=${view}`, { waitUntil: 'domcontentloaded' });
      const bar = page.locator('[data-component="fleet-agents-view"] [data-component="top-bar"]');
      const links = bar.getByRole('navigation', { name: 'Agents views' }).getByRole('link');
      await expect(links).toHaveText(['Live', 'History', 'Delegations', 'Capabilities', 'Policy'], { timeout: 15_000 });
      await expect(bar.locator('[aria-current="page"]')).toHaveText(label!);
      if (view === 'live') await expect(bar.locator('[data-component="agents-meta"]')).toBeVisible();
      if (name === 'phone') heights.push((await bar.boundingBox())!.height);
      for (const element of [...await links.all(), bar.getByRole('button', { name: 'Start agent' })]) {
        const box = (await element.boundingBox())!;
        expect(box.x, label).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, label).toBeLessThanOrEqual(size.width);
      }
      await page.screenshot({ path: info.outputPath(`bar-${view}.png`) });
    }
    // Two lines, on every view.
    for (const height of heights) expect(height).toBeLessThan(80);
  });

  test(`a long task that waits has the width of the page (${name})`, async ({ page }, info) => {
    const summary = `Long ${name}: ${'read every caller of the parser and say what each one expects '.repeat(3)}`.slice(0, 200);
    waiting(`dlg_long_${name}`, summary);
    await page.setViewportSize(size);
    await open(page);
    const cancel = log(page).getByRole('button', { name: `Cancel: ${summary}` });
    await expect(cancel).toBeVisible({ timeout: 15_000 });
    const task = (await row(page, summary).getByText(summary).boundingBox())!;
    if (name === 'phone') {
      expect(task.width).toBeGreaterThan(300);
      expect((await cancel.boundingBox())!.y).toBeGreaterThanOrEqual(task.y + task.height);
    }
    await row(page, summary).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('long.png') });
    db.prepare('DELETE FROM delegation_log WHERE id = ?').run(`dlg_long_${name}`);
  });
}
