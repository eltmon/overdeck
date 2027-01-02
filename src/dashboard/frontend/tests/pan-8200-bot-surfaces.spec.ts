/**
 * PAN-8200: the bots, rooms and folders beside every page of Bots, and the page of one bot, at desktop and phone width, from the keyboard.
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
async function seed(name: string): Promise<{ step: string; item: string; job: string; hostId: string }> {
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
  return { step: (asked.body as { effect: { id: string } }).effect.id, item: items[0]!, job, hostId };
}

const LINES = 30;
/** A job of the bot: a chat with a long history whose step waits, the work that was sent for it, and a worker. */
async function seedJob(name: string): Promise<{ chat: string; work: string; step: string }> {
  const { step, job, hostId } = await seed(name);
  const chats = await import('../../../lib/overdeck/managed-bot-chat-records.js');
  const works = await import('../../../lib/overdeck/managed-bot-work-records.js');
  const slug = name.toLowerCase();
  const botId = idOf(name);
  const owner = { kind: 'operator' as const, id: hostId, label: 'You' };
  const runtime = { harness: 'claude-code' as const, model: 'claude-haiku-5-5', effort: 'high' as const };
  const { chat } = chats.openManagedBotChat({ id: `mbc_${botId.slice(3)}`, botId, hostId, hostIsLocal: true, kind: 'side', owner, installation: hostId, source: 'dashboard', title: 'Repair the login', projectKey: null, threadKey: `seed-${slug}`, runtime }, Date.now());
  chats.bindManagedBotChat(chat.id, { conversation: `mbot-${slug}`, jobId: job });
  for (let line = 1; line <= LINES; line += 1) chats.noteInManagedBotChat(job, 'reply', `Line ${line} of the answer. It says what was looked at and what comes next.`, `mbm_${slug}-${line}`, Date.now());
  const work = `mbw_${botId.slice(3)}`;
  works.insertManagedBotWork({
    id: work, botId, hostId, hostIsLocal: true, owner, targetKey: `seed-${slug}`, target: { kind: 'issue', ref: 'acme/site#12', url: 'https://github.com/acme/site/issues/12', repository: 'acme/site', number: 12 },
    projectKey: 'site', issueId: 'ZBW-12', mode: 'change', route: 'chat', agentId: null, workers: true, track: true, jobId: job,
  } as Parameters<typeof works.insertManagedBotWork>[0], { id: `seed-${slug}-work`, fingerprint: slug }, Date.now());
  works.markManagedBotWorkSent(work, chat.id, Date.now());
  works.insertManagedBotWorkTasks(work, job, [{ name: 'page', brief: 'Made up' }, { name: 'check', brief: 'Made up', kind: 'review', after: ['page'] }], Date.now());
  return { chat: chat.id, work, step };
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
    // The focus comes back one frame later. A key that is pressed before that lands on the row and opens the bot.
    await expect(row(name)).toBeFocused();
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

for (const { name, width } of [{ name: 'Deep', width: 1280 }, { name: 'Slim', width: 390 }]) {
  test(`${name}: the page of a bot, a job and the way back at ${width} px`, async ({ browser }) => {
    const { chat, work, step } = await seedJob(name);
    const context = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (shown: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-bot-${shown}.png`) });
    const tabs = page.getByRole('navigation', { name: `Pages of ${name}`, exact: true });
    const tab = (label: string) => tabs.getByRole('button', { name: label, exact: true });
    const fits = async () => expect(await isTooWide(page)).toBeLessThanOrEqual(0);

    await page.goto(`${dashboard!.baseUrl}/bots?bot=${idOf(name)}&view=home`, { waitUntil: 'domcontentloaded' });
    await expect(tab('Home')).toHaveAttribute('aria-current', 'page', { timeout: 30_000 });
    await expect(page.getByRole('list', { name: 'Needs you', exact: true })).toBeVisible();
    await expect(page.getByRole('form', { name: `For ${name}` })).toBeVisible();
    await fits();
    await shot('home');
    await page.screenshot({ path: join(SHOT_DIR, `${width}-bot-home-full.png`), fullPage: true });
    if (width < 768) for (const button of await page.getByTestId('bot-detail').getByRole('button').all()) if (await button.isVisible()) expect((await button.boundingBox())!.height, await button.textContent() ?? '').toBeGreaterThanOrEqual(44);

    // Each tab is reached from the keyboard, shows its page, and stays inside the row of tabs.
    for (const label of ['Work', 'Activity', 'Automations', 'Connections', 'Memory', 'Access', 'Usage']) {
      await tab(label).press('Enter');
      await expect(tab(label)).toHaveAttribute('aria-current', 'page');
      await expect(tab(label)).toBeInViewport({ ratio: 0.9 });
      await expect(page.getByTestId('bot-detail').locator('h1').first()).toBeVisible({ timeout: 15_000 });
      await fits();
      await shot(label.toLowerCase());
    }

    // The job has its chat, its workers and the step that waits.
    await tab('Work').press('Enter');
    await page.locator(`[data-job="${work}"]`).press('Enter');
    const job = page.getByTestId('bot-job');
    await expect(job.getByTestId('bot-work-task')).toHaveCount(2, { timeout: 15_000 });
    await expect(job.getByRole('heading', { level: 1 })).toBeFocused();
    await fits();
    await shot('job');
    await job.getByRole('list', { name: 'Needs you', exact: true }).getByRole('button').press('Enter');
    await expect(page.locator(`[data-step="${step}"]`)).toBeFocused({ timeout: 15_000 });
    await page.goBack();
    await job.getByRole('button', { name: 'Open the chat “Repair the login”' }).press('Enter');

    // Back brings the place in the chat and the text that was begun.
    const log = page.getByRole('log', { name: 'Messages' });
    await expect(log.getByText(`Line ${LINES} of`)).toBeInViewport({ timeout: 15_000 });
    await page.getByLabel('Message', { exact: true }).fill('Half a thought');
    await log.evaluate((box) => { box.scrollTop = 300; });
    await expect.poll(() => log.evaluate((box) => box.scrollTop)).toBe(300);
    await shot('chat');
    await tab('Home').press('Enter');
    await expect(page.getByTestId('bot-home')).toBeVisible();
    await page.goBack();
    await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Half a thought');
    await expect.poll(() => log.evaluate((box) => box.scrollTop)).toBe(300);
    expect(new URL(page.url()).searchParams.get('chat')).toBe(chat);
    await fits();

    // A paused bot says so and starts nothing. The text stays.
    await tab('Home').press('Enter');
    await page.getByRole('textbox', { name: 'Start something' }).fill('Look at the logs');
    await page.getByRole('button', { name: `Pause ${name}`, exact: true }).press('Enter');
    await expect(page.getByTestId('bot-last-known')).toContainText('is paused', { timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
    await expect(page.getByRole('textbox', { name: 'Start something' })).toHaveValue('Look at the logs');
    await shot('paused');
    await page.getByRole('button', { name: `Resume ${name}`, exact: true }).press('Enter');
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled({ timeout: 15_000 });

    // Without Overdeck the last known state stays.
    await context.setOffline(true);
    await expect(page.getByTestId('bot-last-known')).toContainText('Overdeck does not answer. Last known at', { timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
    await shot('offline');
    await context.setOffline(false);
    await expect(page.getByTestId('bot-last-known')).toBeHidden({ timeout: 20_000 });

    // The quick start makes one chat and goes to it. No bot wakes in this home, so the message waits.
    await page.getByRole('button', { name: 'Start', exact: true }).press('Enter');
    await expect(log.getByText('Look at the logs')).toBeVisible({ timeout: 15_000 });
    await shot('started');
    expect(errors).toEqual([]);
    await context.close();
  });
}

async function hostOf(): Promise<string> {
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  return defaultManagedBotAdmissionDeps().selfId();
}

/** Every control on the screen has a name, is high enough for a finger, and shows where the keyboard is. */
async function checkControls(page: Page, steps: number): Promise<void> {
  const small = await page.locator('button:visible, a:visible, input:visible, textarea:visible, select:visible').evaluateAll((controls) => controls.flatMap((control) => {
    const box = control.getBoundingClientRect();
    const name = control.getAttribute('aria-label') ?? (control as HTMLInputElement).labels?.[0]?.textContent ?? control.textContent ?? '';
    const isInText = control.tagName === 'A' && getComputedStyle(control).display === 'inline';
    return name.trim() === '' || (!isInText && box.height < 43.5 && !(control as HTMLInputElement).type?.match(/checkbox|radio|file/)) ? [`${control.tagName} "${name.trim()}" ${Math.round(box.height)}`] : [];
  }));
  expect(small).toEqual([]);
  for (let index = 0; index < steps; index += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const control = document.activeElement!;
      const { outlineStyle, outlineWidth, boxShadow, borderColor } = getComputedStyle(control);
      const box = control.getBoundingClientRect();
      const ring = (outlineStyle !== 'none' && parseFloat(outlineWidth) > 0) || (boxShadow !== 'none' && boxShadow !== '') || control.matches('input, textarea, select') && borderColor !== '';
      return { what: control.outerHTML.slice(0, 120), ring: control === document.body || ring, isSeen: control === document.body || (box.bottom > 0 && box.top < window.innerHeight) };
    });
    expect(focused).toMatchObject({ ring: true, isSeen: true });
  }
}

test('Pocket: the bots on a phone, from Home to a chat', async ({ browser }) => {
  const { chat } = await seedJob('Pocket');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `390-phone-${step}.png`) });
  const sections = page.getByRole('navigation', { name: 'Phone sections' });
  const at = () => new URL(page.url()).pathname + new URL(page.url()).search;

  await page.goto(`${dashboard!.baseUrl}/m?tab=home`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^Bots/ }).tap({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: /^Pocket(?! docs)/ }).first()).toBeVisible({ timeout: 30_000 });
  expect(at()).toBe('/m/bots');
  expect(await isTooWide(page)).toBeLessThanOrEqual(0);
  await checkControls(page, 6);
  await shot('list');

  await page.locator('[data-bot-row]').filter({ has: page.getByText('Pocket', { exact: true }) }).first().tap();
  await expect(page.getByRole('navigation', { name: 'Pages of Pocket' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Look and decide' }).or(page.getByRole('button', { name: /^Look at/ })).first()).toBeVisible();
  await expect(sections).toBeVisible();
  expect(await isTooWide(page)).toBeLessThanOrEqual(0);
  await checkControls(page, 6);
  await shot('home');

  await page.getByRole('navigation', { name: 'Pages of Pocket' }).getByRole('button', { name: 'Chats' }).tap();
  await page.getByRole('button', { name: /Repair the login/ }).first().tap();
  const log = page.getByRole('log', { name: 'Messages' });
  const last = log.getByText(`Line ${LINES} of the answer.`, { exact: false });
  await expect(last).toBeInViewport({ timeout: 30_000 });
  await expect(sections).toHaveCount(0);
  await shot('chat');
  // The messages have most of the screen, and no line is cut at the side.
  expect((await log.boundingBox())!.height).toBeGreaterThan(330);
  expect(await log.evaluate((box) => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0);
  expect(await isTooWide(page)).toBeLessThanOrEqual(0);
  await checkControls(page, 5);

  // What is written without a network stays, and nobody sends it.
  const sent: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/api/managed-bots/')) sent.push(request.url()); });
  await context.setOffline(true);
  await page.getByRole('textbox', { name: 'Message' }).fill('Look at the third test too');
  await expect(page.getByTestId('bot-last-known').or(page.getByRole('alert')).first()).toBeVisible({ timeout: 20_000 });
  await shot('offline');
  await context.setOffline(false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Look at the third test too', { timeout: 30_000 });
  expect(sent).toEqual([]);

  // A link that the phone was given has no page before it. Back leads up.
  const fresh = await context.newPage();
  await fresh.goto(`${dashboard!.baseUrl}/m/bots?bot=${idOf('Pocket')}&chat=${chat}`, { waitUntil: 'domcontentloaded' });
  await expect(fresh.getByRole('heading', { level: 1, name: 'Pocket' })).toBeVisible({ timeout: 30_000 });
  await fresh.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(fresh).toHaveURL(/\/m\/bots\?bot=mb_\w+$/);
  await expect(fresh.getByRole('navigation', { name: 'Pages of Pocket' })).toBeVisible();
  expect(errors).toEqual([]);
  await context.close();
});

test('Palm: a phone and a desktop have the same step open, and it is decided once', async ({ browser }) => {
  const [first, second] = [await seed('Palm'), await seed('Glove')];
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const deskContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const [phone, desk] = [await phoneContext.newPage(), await deskContext.newPage()];
  const card = (page: Page, bot: string) => page.getByTestId('managed-bot-step').filter({ has: page.getByRole('button', { name: `Deny reply for ${bot}` }) });
  const open = async (step: string, bot: string) => {
    await phone.goto(`${dashboard!.baseUrl}/m/bots?view=approvals&step=${step}`, { waitUntil: 'domcontentloaded' });
    await desk.goto(`${dashboard!.baseUrl}/bots?view=approvals&step=${step}`, { waitUntil: 'domcontentloaded' });
    for (const page of [phone, desk]) await expect(card(page, bot)).toBeVisible({ timeout: 30_000 });
  };
  const decisions: number[] = [];
  for (const page of [phone, desk]) page.on('response', (response) => { if (response.url().endsWith('/decide')) decisions.push(response.status()); });

  await open(first.step, 'Palm');
  expect(await isTooWide(phone)).toBeLessThanOrEqual(0);
  await checkControls(phone, 4);
  await phone.screenshot({ path: join(SHOT_DIR, '390-phone-step.png') });
  await desk.screenshot({ path: join(SHOT_DIR, '1280-phone-step.png') });

  // The phone loses its network. The desktop decides, and the phone shows the outcome when it is back.
  await phoneContext.setOffline(true);
  await expect(phone.getByTestId('managed-bot-steps-note')).toContainText('Nothing is sent later', { timeout: 20_000 });
  await card(phone, 'Palm').getByRole('button', { name: 'Deny reply for Palm' }).tap({ force: true });
  await phone.screenshot({ path: join(SHOT_DIR, '390-phone-step-offline.png') });
  await card(desk, 'Palm').getByRole('button', { name: 'Deny reply for Palm' }).press('Enter');
  await expect(card(desk, 'Palm')).toHaveCount(0);
  await phoneContext.setOffline(false);
  await expect(card(phone, 'Palm')).toHaveCount(0, { timeout: 30_000 });
  await expect(phone.getByTestId('managed-bot-authority')).toContainText('You denied reply for Palm.');
  expect(decisions).toEqual([200]);

  // The phone still shows a step that the desktop has settled: its list stands still.
  await open(second.step, 'Glove');
  const old = await phone.evaluate(async () => (await fetch('/api/managed-bots/authority')).text());
  await phone.route('**/api/managed-bots/authority', (route) => route.fulfill({ contentType: 'application/json', body: old }));
  await card(desk, 'Glove').getByRole('button', { name: 'Deny reply for Glove' }).press('Enter');
  await expect(card(desk, 'Glove')).toHaveCount(0);
  await phone.unroute('**/api/managed-bots/authority');
  await card(phone, 'Glove').getByRole('button', { name: 'Deny reply for Glove' }).tap();
  await expect(phone.getByText('reply was decided before, here or on another device. Your decision changed nothing.', { exact: false })).toBeVisible();
  await phone.screenshot({ path: join(SHOT_DIR, '390-phone-step-elsewhere.png') });
  expect(decisions).toEqual([200, 200, 409]);
  await phoneContext.close();
  await deskContext.close();
});

test('Mitten: every page of the bots fits a phone', async ({ browser }) => {
  const { step, item } = await seed('Mitten');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const bot = `bot=${idOf('Mitten')}`;
  for (const query of [
    `view=approvals&step=${step}`, `view=items&item=${item}`, 'view=rules', 'view=accounts', 'view=rooms', 'view=new-room', 'view=library', 'view=import', 'view=manage', 'view=create', 'send=',
    `${bot}&view=home`, bot, `${bot}&view=work`, `${bot}&view=activity`, `${bot}&view=automations`, `${bot}&view=apps`, `${bot}&view=memory`, `${bot}&view=people`, `${bot}&view=upkeep`, `${bot}&view=job`,
  ]) {
    await page.goto(`${dashboard!.baseUrl}/m/bots?${query}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('phone-bots').getByRole('heading').first(), query).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/^Loading/), query).toHaveCount(0, { timeout: 15_000 });
    expect(await isTooWide(page), query).toBeLessThanOrEqual(0);
    const cut = await page.getByTestId('bots-page-scroll').evaluate((box) => box.scrollWidth - box.clientWidth);
    expect(cut, query).toBeLessThanOrEqual(0);
    await test.step(query, () => checkControls(page, 3));
    await page.screenshot({ path: join(SHOT_DIR, `390-phone-page-${query.replace(/mb\w+_\w+/g, 'x').replace(/\W+/g, '-')}.png`) });
  }
  await context.close();
});
