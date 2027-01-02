/**
 * PAN-8191 WI-3: sending an issue to a bot, and its work in the chat, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway
 * `OVERDECK_HOME`. That server is a peer, so it wakes no bot and no agent starts. The project, its Linear prefix and the
 * bots are made up. No Linear key is there, so nothing is asked outside; the chat then says that the text could not be read.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8191';
const ISSUE = 'https://linear.app/example/issue/ZBW-12/fix-the-sign-in-page';
const PROJECT = 'zbw-site';
let dashboard: IsolatedDashboard | null = null;

test.setTimeout(180_000);
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  process.env['OVERDECK_HOME'] = dashboard.home;
  mkdirSync(SHOT_DIR, { recursive: true });
  const path = join(dashboard.home, 'made-up-site');
  mkdirSync(path);
  writeFileSync(join(dashboard.home, 'projects.yaml'), `projects:\n  ${PROJECT}:\n    name: Site\n    path: ${path}\n    issue_prefix: ZBW\n    issue_tracker: linear\n`);
});
test.afterAll(async () => {
  await (await import('../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  await dashboard?.stop();
  dashboard = null;
});

async function seedBot(name: string, projects: string[]): Promise<string> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  const handle = name.toLowerCase().replace(' ', '-');
  const id = `mb_${Buffer.from(handle.padEnd(16, '-')).toString('hex').slice(0, 32)}`;
  insertManagedBot({
    id, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle, name, purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects, skills: [],
  }, { id: `seed-${handle}-bot`, fingerprint: handle }, Date.now());
  return id;
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: choose a bot, send, follow and stop at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const send = page.getByTestId('send-bot-work');

    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Send to bot' }).press('Enter');
    const address = send.getByRole('textbox', { name: 'Address or ID' });
    await expect(address).toBeFocused({ timeout: 30_000 });
    await address.fill('https://linear.app/example/issue/QQQ-1/other');
    await address.press('Enter');
    await expect(send.getByRole('alert')).toContainText('Cannot send https://linear.app/example/issue/QQQ-1/other.');
    await shot('error');
    await send.getByRole('button', { name: 'Use another address' }).press('Enter');
    await address.fill(ISSUE);
    await address.press('Enter');
    if (name === 'Wide') {
      await expect(send.getByText('You have no bot yet.')).toBeVisible();
      await shot('empty');
    }

    const botId = await seedBot(`${name} ops`, [PROJECT]);
    await seedBot(`${name} docs`, []);
    await page.goto(`${dashboard!.baseUrl}/bots?${new URLSearchParams({ send: ISSUE })}`, { waitUntil: 'domcontentloaded' });
    await expect(send.getByRole('heading', { name: 'Send to bot' })).toBeFocused({ timeout: 30_000 });
    const docs = send.getByRole('radio', { name: `${name} docs` });
    await expect(docs).toBeDisabled();
    await expect(docs).toHaveAccessibleDescription('The bot may not work on this project for you.');
    await send.getByRole('radio', { name: `${name} ops` }).press('Space');
    await send.getByRole('textbox', { name: 'Note (optional)' }).fill('Look at Safari first.');
    await send.getByLabel('Files').setInputFiles({ name: 'log.txt', mimeType: 'text/plain', buffer: Buffer.from('made up') });
    await expect(send.getByTestId('bot-work-destination')).toContainText('A change goes through ZBW-12 and its review.');
    await shot('form');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    if (width < 768) for (const button of await send.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // Without a network the input stays, and the same request goes out afterwards.
    await context.setOffline(true);
    await send.getByRole('button', { name: 'Send', exact: true }).press('Enter');
    await expect(send.getByText('Overdeck does not answer. Check that it runs, then try again.').last()).toBeVisible();
    await expect(send.getByText(/^This may be old\./)).toBeVisible({ timeout: 20_000 });
    await expect(send.getByRole('textbox', { name: 'Note (optional)' })).toHaveValue('Look at Safari first.');
    await shot('offline');
    await context.setOffline(false);
    await send.getByRole('button', { name: 'Send', exact: true }).press('Enter');

    const chat = page.getByTestId('bot-chat');
    const card = chat.getByRole('region', { name: 'Work' });
    await expect(card).toContainText('Sent from ZBW-12', { timeout: 30_000 });
    expect(new URL(page.url()).searchParams.get('bot')).toBe(botId);
    await expect(chat.getByText('Look at Safari first.')).toBeVisible();
    await expect(chat.getByRole('link', { name: 'log.txt' })).toBeVisible();
    await expect(chat).not.toContainText('OVERDECK_TRACKER_TEXT');

    const { insertManagedBotWorkTasks, listManagedBotWorkOf } = await import('../../../lib/overdeck/managed-bot-work-records.js');
    const [work] = listManagedBotWorkOf({ chatId: new URL(page.url()).searchParams.get('chat')! });
    insertManagedBotWorkTasks(work!.id, 'mbj_made-up', [{ name: 'page', brief: 'Made up' }, { name: 'check', brief: 'Made up', kind: 'review', after: ['page'] }], Date.now());
    await expect(card).toContainText('0 of 2 tasks done', { timeout: 15_000 });
    await card.getByRole('button', { name: 'Show progress: ZBW-12' }).press('Enter');
    await expect(card.getByTestId('bot-work-task')).toHaveCount(2);
    await expect(card).toContainText('It starts when page is done.');
    await shot('chat');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    if (width < 768) for (const button of await card.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // The way back: the issue opens over the chat.
    await card.getByRole('link', { name: 'ZBW-12' }).press('Enter');
    await expect(page.getByTestId('issue-drawer').or(page.getByRole('dialog')).first()).toBeVisible({ timeout: 15_000 });
    await shot('issue');
    await page.keyboard.press('Escape');

    await card.getByRole('button', { name: 'Stop the work on ZBW-12' }).press('Enter');
    await page.getByRole('button', { name: 'Stop the work', exact: true }).press('Enter');
    await expect(card).toContainText('You stopped the work', { timeout: 15_000 });
    await shot('stopped');
    expect(errors).toEqual([]);
    await context.close();
  });
}
