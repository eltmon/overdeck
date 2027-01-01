/**
 * PAN-8200: the bots, rooms and folders beside every page of Bots, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway `OVERDECK_HOME`. That server
 * is a peer, so it wakes no bot and no agent starts. The test writes bots, a step that waits and items into that home through the records
 * the server uses. All data is made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8200';
let dashboard: IsolatedDashboard | null = null;

test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  process.env['OVERDECK_HOME'] = dashboard.home;
  mkdirSync(SHOT_DIR, { recursive: true });
});
test.afterAll(async () => {
  await (await import('../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  await dashboard?.stop();
  dashboard = null;
});

const idOf = (name: string): string => `mb_${Buffer.from(name.toLowerCase().padEnd(16, '-')).toString('hex').slice(0, 32)}`;

/** Two bots. The first one waits for an approval, and has two items. */
async function seed(name: string): Promise<{ step: string; item: string }> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { confirmManagedBotBoundary, insertManagedBotGrant, startManagedBotJob } = await import('../../../lib/overdeck/managed-bot-authority-records.js');
  const { insertManagedBotItem, OVERDECK_ITEM_ACTOR } = await import('../../../lib/overdeck/managed-bot-item-records.js');
  const { admissionManagedBotAuthority, defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const { effectsManagedBotAuthority } = await import('../../server/services/managed-bots/authority-effects.js');
  const slug = name.toLowerCase();
  const runner = { kind: 'agent' as const, id: `agent-${slug}` };
  let job = '';
  const deps = { ...defaultManagedBotAdmissionDeps(), jobOfSession: (_kind: string, id: string) => (id === runner.id ? job : null) };
  const admission = admissionManagedBotAuthority(deps);
  const hostId = await deps.selfId();
  for (const bot of [name, `${name} docs`]) {
    insertManagedBot({
      id: idOf(bot), ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: bot.toLowerCase().replace(' ', '-'), name: bot, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
    }, { id: `seed-${idOf(bot)}`, fingerprint: bot }, Date.now());
  }
  // An answer to somebody the bot is shared with waits for the operator.
  insertManagedBotGrant({ id: `mbg_${slug}`, botId: idOf(name), principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request'], projects: null }, null, Date.now());
  const ada = { kind: 'member' as const, tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
  const filed = await admission.request({ via: 'credential', credential: ada }, idOf(name), { text: 'Sum up the week', operationId: `ada-${slug}-01` });
  job = (filed.body as { job: { id: string } }).job.id;
  startManagedBotJob(job, runner, Date.now());
  confirmManagedBotBoundary(runner);
  const session = { kind: 'token' as const, tokenId: `t-${runner.id}`, scopes: ['tell' as const], agentId: runner.id, agentKind: 'agent' as const };
  const asked = await effectsManagedBotAuthority(admission).propose(session, { action: 'reply', resource: 'thread', args: { text: 'Three changes landed.' }, operationId: `step-${slug}-0` });
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  const items = ['Fix the flaky login test', 'Write the notes'].map((title, index) => {
    const id = `mbi_${Buffer.from(`${slug}${index}`.padEnd(16, '-')).toString('hex').slice(0, 32)}`;
    insertManagedBotItem({
      id, botId: idOf(name), hostId, hostIsLocal: true, title: `${name}: ${title}`, urgent: false, dueAtMs: null, projectKey: null, owner: { kind: 'operator', id: hostId, label: 'You' }, installation: 'local', source: 'dashboard',
      chatId: null, jobId: null, thread: null, event: null, issueId: null, pullRequest: null,
    }, OVERDECK_ITEM_ACTOR, { id: `seed-${slug}-item-${index}`, fingerprint: title }, Date.now());
    return id;
  });
  return { step: (asked.body as { effect: { id: string } }).effect.id, item: items[0]! };
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: folders, pins, search and review at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-nav-${step}.png`) });
    const nav = page.getByRole('navigation', { name: 'Bots, rooms and folders' });
    /** Where there is no room for both, a button brings the list. */
    const openList = async () => { if (width < 768 && !(await nav.isVisible())) await page.getByRole('button', { name: 'Bots, rooms and folders' }).press('Enter'); };
    const row = (label: string, list = 'All') => nav.getByRole('list', { name: list, exact: true }).locator('[data-bot-row]').filter({ has: page.getByText(label, { exact: true }) });
    const order = () => nav.getByRole('list', { name: 'All', exact: true }).locator('[data-bot-row] .truncate').allTextContents();
    const menu = async (label: string, action: string) => {
      await nav.getByRole('list', { name: 'All', exact: true }).getByRole('button', { name: `Actions for ${label}`, exact: true }).press('Enter');
      await page.getByRole('menuitem', { name: action, exact: true }).press('Enter');
    };
    const fits = async () => {
      expect(await isTooWide(page)).toBeLessThanOrEqual(0);
      if (width < 768) for (const button of await nav.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    };

    if (width === 1280) {
      await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
      // With the activity feed this width has no room for both, so the list is behind its button. Without it there is.
      await expect(page.getByRole('button', { name: 'Bots, rooms and folders' })).toBeVisible({ timeout: 30_000 });
      await page.getByRole('button', { name: 'Toggle activity feed' }).press('Enter');
      await expect(nav.getByText(/^No bots yet\./)).toBeVisible({ timeout: 30_000 });
      await shot('empty');
    }
    const { step, item } = await seed(name);
    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await openList();
    await expect(row(name)).toBeVisible({ timeout: 30_000 });

    // A folder with the bot that waits, folded. The bot is pinned as well.
    await nav.getByRole('button', { name: 'Add', exact: true }).press('Enter');
    await page.getByRole('menuitem', { name: 'New folder' }).press('Enter');
    const folder = `${name} folder`;
    await expect(page.getByRole('textbox', { name: 'Name of the folder' })).toBeFocused();
    await page.getByRole('textbox', { name: 'Name of the folder' }).fill(folder);
    await shot('new-folder');
    await page.getByRole('textbox', { name: 'Name of the folder' }).press('Enter');
    await expect(row(folder)).toBeFocused();
    await menu(name, `Move to ${folder}`);
    await menu(name, 'Pin');
    await expect(row(name)).toBeFocused();
    await row(folder).press('Enter');
    await expect(row(folder)).toHaveAttribute('aria-expanded', 'false');
    await expect(row(name, 'Pinned')).toBeVisible();
    await fits();

    // The keyboard moves the folder down, and the focus goes with it.
    const before = await order();
    await row(folder).press('Alt+ArrowDown');
    await expect(row(folder)).toBeFocused();
    const after = await order();
    expect(after).not.toEqual(before);
    await shot('moved');
    await expect.poll(async () => (await import('../../../lib/overdeck/managed-bot-layout-records.js')).getManagedBotLayout({ kind: 'operator', id: await hostOf() }).layout.folders.some((entry) => entry.name === folder && entry.isFolded)).toBe(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openList();
    await expect(row(folder)).toBeVisible({ timeout: 30_000 });
    expect(await order()).toEqual(after);
    await expect(row(name, 'Pinned')).toBeVisible();

    // One badge at the folded folder. Its list opens the exact step, and the folder stays folded.
    await nav.getByRole('button', { name: `1 request needs you in ${folder}` }).press('Enter');
    await shot('review');
    await nav.getByRole('list', { name: `Needs you in ${folder}` }).getByRole('button', { name: /^Approval: / }).press('Enter');
    await expect(page.locator(`[data-step="${step}"]`)).toBeFocused({ timeout: 15_000 });
    await shot('step');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);

    // A search goes through the folded folder to one item.
    await openList();
    await nav.getByRole('searchbox', { name: 'Search bots and jobs' }).fill(`${name} flaky login`);
    await expect(nav.getByRole('list', { name: 'Found' }).getByRole('button')).toHaveCount(1);
    await shot('found');
    await nav.getByRole('list', { name: 'Found' }).getByRole('button').press('Enter');
    await expect(page.locator(`[data-item="${item}"] button[aria-expanded="true"]`)).toBeFocused({ timeout: 15_000 });
    await shot('item');

    // Without Overdeck the rows stay, and the list says that they may be old.
    await openList();
    await nav.getByRole('searchbox', { name: 'Search bots and jobs' }).fill('');
    await context.setOffline(true);
    await expect(nav.getByText(/This list may be old/)).toBeVisible({ timeout: 20_000 });
    await expect(row(folder)).toBeVisible();
    await shot('offline');
    await context.setOffline(false);
    await expect(nav.getByText(/This list may be old/)).toBeHidden({ timeout: 20_000 });

    // Only the folder goes.
    await menu(folder, 'Delete the folder');
    await expect(row(folder)).toHaveCount(0);
    await expect(row(name)).toBeVisible();

    await page.goto(`${dashboard!.baseUrl}/bots?bot=${idOf('nobody')}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'This bot is not here' })).toBeFocused({ timeout: 30_000 });
    await shot('missing');
    expect(errors).toEqual([]);
    await context.close();
  });
}

async function hostOf(): Promise<string> {
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  return defaultManagedBotAdmissionDeps().selfId();
}
