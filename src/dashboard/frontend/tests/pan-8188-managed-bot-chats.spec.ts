/**
 * PAN-8188 WI-3: the chats with a managed bot at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway
 * `OVERDECK_HOME`. That server is a peer, which takes no message to a bot, so the test runs the same driver on that home.
 * The bot lives on a computer that is not linked, so its messages wait and no agent starts. The answer in the first
 * chat is written into that home by the test. All data here is made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8188';
let dashboard: IsolatedDashboard | null = null;

test.setTimeout(180_000);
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

async function seed(name: string): Promise<string> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const slug = name.toLowerCase();
  const id = `mb_${Buffer.from(slug.padEnd(16, '-')).toString('hex').slice(0, 32)}`;
  insertManagedBot({
    id, ownerId: `operator:${await defaultManagedBotAdmissionDeps().selfId()}`, hostId: '99999999-9999-4999-8999-999999999999', hostLabel: 'Laptop', hostIsLocal: false, handle: slug, name, purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
  }, { id: `create-bot-${slug}`, fingerprint: slug }, Date.now());
  return id;
}

/** One look of the driver at every chat, as the primary dashboard takes it every few seconds. */
async function drive(): Promise<void> {
  const { admissionManagedBotAuthority } = await import('../../server/services/managed-bots/authority-admission.js');
  const { effectsManagedBotAuthority } = await import('../../server/services/managed-bots/authority-effects.js');
  const { resumeManagedBotChats } = await import('../../server/services/managed-bots/chats-resume.js');
  const admission = admissionManagedBotAuthority();
  await resumeManagedBotChats(admission, effectsManagedBotAuthority(admission)).pass();
}

/** The bot answers the first message of the chat. */
async function answer(chatId: string, text: string): Promise<void> {
  const { getOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
  const db = getOverdeckDatabase();
  db.prepare("UPDATE managed_bot_chat_messages SET status = 'answered', code = NULL WHERE chat_id = ?").run(chatId);
  db.prepare("INSERT INTO managed_bot_chat_messages (id, chat_id, host_id, bot_id, sender, text, files, created_at) SELECT ?, id, host_id, bot_id, 'bot', ?, '[]', ? FROM managed_bot_chats WHERE id = ?")
    .run(`mbm_${chatId.slice(4)}`, text, Date.now(), chatId);
}

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: home, side chats, pending and cancel at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    // The page asks again every 2 to 5 seconds. Its clock moves there at once where a step waits for that.
    await page.clock.install();
    const nextPoll = () => page.clock.fastForward(5_000);
    const isPhone = width < 768;
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`) });
    const inbox = page.getByTestId('bot-chats');
    const list = inbox.getByRole('navigation', { name: 'Chats' });
    const thread = inbox.getByRole('region', { name: 'Chat', exact: true });
    const field = thread.getByRole('textbox', { name: 'Message' });
    const chatOf = () => new URL(page.url()).searchParams.get('chat') ?? '';
    const botId = await seed(name);

    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: `Chat with ${name}` }).press('Enter');
    await expect(list.getByRole('button', { name: 'Home' })).toBeVisible({ timeout: 30_000 });
    await expect(list.getByRole('combobox', { name: 'Bot' })).toHaveValue(botId);
    await expect(thread).toBeVisible({ visible: !isPhone });
    // The button that was pressed is gone with its page. The keyboard goes on in the chat, or in the list where only that fits.
    await expect(isPhone ? list.locator('[aria-current]') : field).toBeFocused();

    // A first side chat, only with the keyboard.
    await list.getByRole('button', { name: 'New chat' }).press('Enter');
    await expect(field).toBeFocused();
    await expect(thread.getByText('Nothing here yet. The bot starts when you send the first message.')).toBeVisible();
    await shot('new');
    await page.keyboard.type('Check the changelog');
    await page.keyboard.press('Enter');
    await expect(thread.getByRole('heading', { name: 'Check the changelog' })).toBeVisible();
    await drive();
    await nextPoll();
    await expect(thread.getByText('Waiting for Laptop. It is offline. The message goes out once it is back.')).toBeVisible({ timeout: 15_000 });
    await expect(field).toBeFocused();
    await page.keyboard.type('Drop this one');
    await page.keyboard.press('Enter');
    await thread.getByRole('button', { name: 'Cancel: Drop this one' }).press('Enter');
    await expect(thread.getByText('Cancelled. The bot never got it.')).toBeVisible();
    await expect(isPhone ? thread.getByRole('heading', { name: 'Check the changelog' }) : field).toBeFocused();
    if (isPhone) for (const button of await thread.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await thread.getByRole('button', { name: 'Rename' }).press('Enter');
    await shot('rename');
    await thread.getByRole('form', { name: 'Rename the chat' }).getByRole('button', { name: 'Cancel' }).press('Enter');
    await expect(thread.getByRole('heading', { name: 'Check the changelog' })).toBeFocused();

    // A half-written message outlives a visit to the Bots page.
    await field.fill('Half a thought');
    if (isPhone) await thread.getByRole('button', { name: 'Back to the chats' }).press('Enter');
    await list.getByRole('button', { name: 'Manage bots' }).press('Enter');
    await expect(page.getByTestId('bots-page')).toBeVisible();
    await page.goBack();
    if (isPhone) await page.goBack();
    await expect(field).toHaveValue('Half a thought');
    await field.fill('');
    await shot('pending');
    const first = chatOf();

    // Another chat, and an answer in the first one meanwhile.
    if (isPhone) await thread.getByRole('button', { name: 'Back to the chats' }).press('Enter');
    await list.getByRole('button', { name: 'Home' }).press('Enter');
    await expect(thread.getByRole('heading', { name: `${name}: Home` })).toBeVisible();
    if (isPhone) await expect(thread.getByRole('heading', { name: `${name}: Home` })).toBeFocused();
    await answer(first, `The **changelog** is right. ${'word'.repeat(80)}`);
    if (isPhone) {
      await thread.getByRole('button', { name: 'Back to the chats' }).press('Enter');
      await expect(list.getByRole('button', { name: 'Check the changelog' })).toBeVisible();
      await expect(list.locator('[aria-current]')).toBeFocused();
    } else {
      await list.getByRole('button', { name: 'Home' }).focus();
    }
    await nextPoll();
    await expect(list.getByRole('button', { name: /^Unread/ })).toBeVisible({ timeout: 15_000 });
    await shot('unread');
    await list.getByRole('button', { name: 'Home' }).focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(thread.getByText('The changelog is right.')).toBeVisible();
    await expect(list.getByRole('button', { name: /^Unread/ })).toHaveCount(0, { timeout: 15_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await shot('answered');
    // The inbox goes by the room it has: beside the side columns of a small window only the chat fits.
    await page.setViewportSize({ width: isPhone ? 1280 : 900, height: 900 });
    // The activity feed turns into an overlay on the way, so the inbox changes its width more than once.
    const room = () => inbox.evaluate((element) => element.clientWidth);
    await expect.poll(async () => { const before = await room(); await page.waitForTimeout(300); return before === await room(); }).toBe(true);
    expect(await room() >= 540).toBe(isPhone);
    await expect(list).toBeVisible({ visible: isPhone });
    await expect(thread).toBeVisible();
    await shot('other-width');
    await page.setViewportSize({ width, height: 900 });

    // Closing keeps the messages.
    await thread.getByRole('button', { name: 'Close chat' }).press('Enter');
    await expect(thread.getByText(/^This chat is closed\./)).toBeVisible();
    await expect(thread.getByText('The changelog is right.')).toBeVisible();
    await shot('closed');
    await thread.getByRole('button', { name: 'Open again' }).press('Enter');
    await expect(field).toBeVisible();

    await context.setOffline(true);
    await nextPoll();
    await expect(thread.getByText(/^This chat may be old\./)).toBeVisible({ timeout: 20_000 });
    await expect(thread.getByText('The changelog is right.')).toBeVisible();
    await shot('offline');
    await context.close();
  });
}
