/**
 * PAN-8198, PAN-8422: rooms of bots and people, what is deleted in them, and "People and other bots" of a bot, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway `OVERDECK_HOME`. No model
 * is asked: the bots of this computer are paused, and the linked computer of the room does not exist. All data is made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8198';
const LAPTOP = '22222222-2222-4222-8222-222222222222';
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

const idOf = (name: string): string => `mb_${Buffer.from(name.toLowerCase().padEnd(16, '-')).toString('hex').slice(0, 32)}`;
async function hostOf(): Promise<string> {
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  return defaultManagedBotAdmissionDeps().selfId();
}
async function seedBot(name: string, handle: string): Promise<void> {
  const { insertManagedBot, setManagedBotState } = await import('../../../lib/overdeck/managed-bot-records.js');
  const hostId = await hostOf();
  insertManagedBot({
    id: idOf(name), ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle, name, purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
  }, { id: `seed-${handle}-bot`, fingerprint: 'bot' }, Date.now());
  setManagedBotState(idOf(name), 1, 'pause', { id: `seed-${handle}-pause`, fingerprint: 'pause' }, Date.now());
}

/** A bot of a linked computer comes in, and works on a post there. That computer is not there any more, so it can confirm nothing. */
async function seedRemoteWork(roomId: string, width: number): Promise<void> {
  const { changeManagedBotRoom, getManagedBotRoom, insertManagedBotRoomPost, settleManagedBotRoomRun } = await import('../../../lib/overdeck/managed-bot-room-records.js');
  const { moveManagedBotHandoff, insertManagedBotHandoff } = await import('../../../lib/overdeck/managed-bot-handoff-records.js');
  const me = { kind: 'operator' as const, id: await hostOf(), label: 'You' };
  const ref = `${LAPTOP}/${idOf('There')}`;
  const [member, post, run, handoff] = ['mbrm', 'mbrp', 'mbrr', 'mbh'].map((prefix) => `${prefix}_seed${width}`) as [string, string, string, string];
  const { revision } = getManagedBotRoom(roomId)!;
  changeManagedBotRoom(roomId, revision, { action: 'add', member: { id: member, ref, principal: null, role: null, name: 'Ops', handle: `ops${width}`, computer: 'laptop' } }, { id: `seed-${width}-member`, fingerprint: 'member' }, Date.now());
  insertManagedBotRoomPost(
    { id: post, roomId, parentId: null, author: me, text: `@ops${width}/laptop Is the build green?`, files: [], kind: 'question', isDirect: false, to: [member], state: 'posted', dueAtMs: Date.now() },
    [{ id: run, memberId: member }], { id: `seed-${width}-post`, fingerprint: 'post' }, Date.now(),
  );
  const kept = insertManagedBotHandoff({
    id: handoff, direction: 'out', correlationId: `seed-${width}`, peerHost: LAPTOP, kind: 'question', from: null, to: ref, chain: [], origin: { hostId: me.id, botId: null, label: 'You' }, actor: me, projectKey: null,
    skills: null, maxUsd: null, text: 'Is the build green?', files: [], roomId, postId: post, jobId: null, chatId: null, messageId: null, status: 'running', code: null, nextAtMs: null,
  }, { id: `seed-${width}-handoff`, fingerprint: 'handoff' }, Date.now());
  if (kept.kind !== 'kept') throw new Error(kept.kind);
  moveManagedBotHandoff(kept.handoff, { attempts: 1, isAcknowledged: true }, Date.now());
  settleManagedBotRoomRun(run, { handoffId: handoff }, Date.now());
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: a room, its stops and the people of a bot at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const fits = async () => {
      expect(await isTooWide(page)).toBeLessThanOrEqual(0);
      if (width < 768) for (const button of await page.getByRole('main').getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    };
    await seedBot(name, name.toLowerCase());
    const other = `${name}-docs`;
    await seedBot(other, other.toLowerCase());

    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Show rooms' }).press('Enter');
    await expect(page.getByRole('heading', { name: 'Rooms', level: 1 })).toBeFocused({ timeout: 30_000 });
    await shot('rooms');
    await page.getByRole('button', { name: 'New room' }).press('Enter');
    const form = page.getByRole('form', { name: 'New room' });
    await expect(form.getByLabel('Name')).toBeFocused();
    await form.getByLabel('Name').fill(`Launch ${name}`);
    await form.getByRole('checkbox', { name: new RegExp(`^${name}, bot on `) }).press('Space');
    await form.getByRole('checkbox', { name: new RegExp(`^${other}, bot on `) }).press('Space');
    await shot('new-room');
    await fits();
    await form.getByRole('button', { name: 'Make the room' }).press('Enter');
    const room = page.getByTestId('bot-room');
    await expect(room.getByRole('heading', { name: `Launch ${name}` })).toBeFocused();
    await expect(room).toContainText('Nothing here yet.');
    await shot('empty');

    // A post for one bot. The bot is paused, so it waits, and the other one hears nothing.
    const field = room.getByLabel('Post', { exact: true });
    await field.fill(`@${name.toLowerCase()} Write the summary`);
    await expect(room.getByTestId('room-named')).toContainText(`Asks ${name} on `);
    await field.press('Enter');
    await expect(room.getByTestId('room-run')).toHaveCount(1);
    await expect(room.getByTestId('room-run')).toContainText(`${name} on `);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('');
    await shot('posted');

    // An answer in the thread, only for the other bot, for later. Then it is taken back.
    await room.getByRole('button', { name: /^Reply to You/ }).press('Enter');
    await expect(field).toBeFocused();
    await field.fill(`@${other.toLowerCase()} Check it tomorrow`);
    await room.getByText('Files, a later time, or hand over a task').press('Enter');
    await room.getByLabel('Send later').fill(`${new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)}T09:00`);
    await room.getByRole('button', { name: 'Post later' }).press('Enter');
    await expect(room.getByRole('status')).toContainText('It goes out at');
    await expect(room.getByRole('list', { name: 'Answers to you' })).toContainText('Nobody was asked yet.');
    await shot('scheduled');
    await room.getByRole('button', { name: /^Take back the post/ }).press('Enter');
    await expect(room.getByRole('status')).toHaveText('It will not be posted.');
    await expect(room.getByRole('list', { name: 'Answers to you' })).toContainText('It was not posted.');

    // Work on a computer that is away stays open after the stop.
    await seedRemoteWork(new URL(page.url()).searchParams.get('room')!, width);
    await expect(room).toContainText('Ops on laptop works on it.', { timeout: 15_000 });
    await room.getByRole('button', { name: 'Stop work' }).press('Enter');
    await shot('stop');
    await fits();
    await room.getByRole('button', { name: 'Stop what runs' }).press('Enter');
    await expect(room.getByTestId('room-outstanding')).toContainText('1 still open: Ops on laptop.');
    await expect(room.getByRole('heading', { name: `Launch ${name}` })).toBeFocused();
    await shot('outstanding');

    // A deleted post is a line without its words. The answer under it stays, and the computer that is away still has a copy.
    const posts = room.getByTestId('room-post');
    await posts.first().getByRole('button', { name: /^Delete the post of You/ }).press('Enter');
    const card = page.getByRole('alertdialog');
    await expect(card).toContainText('Delete this post?');
    await expect(card).toContainText('Write the summary');
    await expect(card.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await shot('delete-post');
    await card.getByRole('button', { name: 'Delete the post' }).press('Enter');
    await expect(room.getByRole('status')).toHaveText('The post is deleted.');
    await expect(room.getByRole('heading', { name: `Launch ${name}` })).toBeFocused();
    await expect(posts.first()).toHaveText(/^A post by .+ was deleted\.$/, { timeout: 15_000 });
    await expect(posts.first().getByRole('button')).toHaveCount(0);
    await expect(room).not.toContainText('Write the summary');
    await expect(room.getByRole('list', { name: 'Answers to you' })).toContainText('It was not posted.');
    await posts.last().getByRole('button', { name: /^Delete the post of You/ }).press('Enter');
    await card.getByRole('button', { name: 'Delete the post' }).press('Enter');
    await expect(posts.last()).toContainText('laptop was asked to delete its copy and has not confirmed it yet.');
    await shot('deleted-posts');
    await fits();

    await room.getByRole('button', { name: 'Members' }).press('Enter');
    await expect(room.getByRole('region', { name: 'Members' })).toContainText(`@ops${width}/laptop`);
    await shot('members');
    await fits();
    await room.getByRole('button', { name: new RegExp(`^Take out ${other} `) }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Take out' }).press('Enter');
    await expect(room.getByRole('status')).toContainText('is out.');
    await expect(room.getByRole('list', { name: 'Members' })).not.toContainText(other);

    await context.setOffline(true);
    await expect(room.getByRole('alert')).toContainText('This room may be old.', { timeout: 20_000 });
    await shot('offline');
    await context.setOffline(false);

    // The closed room goes with everything in it, and the page Rooms says who was asked.
    await expect(room.getByRole('alert')).toHaveCount(0, { timeout: 20_000 });
    await room.getByRole('button', { name: 'Close the room' }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Close the room' }).press('Enter');
    await expect(room).toContainText('This room is closed.');
    await shot('closed');
    await fits();
    await room.getByRole('button', { name: 'Delete the room' }).press('Enter');
    await expect(card).toContainText(`Delete the room "Launch ${name}" and its 1 post?`);
    await expect(card.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await shot('delete-room');
    await card.getByRole('button', { name: 'Delete the room' }).press('Enter');
    const rooms = page.getByTestId('bot-rooms');
    await expect(rooms.getByRole('status')).toHaveText('The room is deleted.');
    await expect(rooms.getByRole('heading', { name: 'Rooms', level: 1 })).toBeFocused();
    await expect(rooms).not.toContainText(`Launch ${name}`);
    await shot('room-deleted');
    await fits();

    // The people of a bot, and which bots it may ask.
    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: `People and other bots of ${name}`, exact: true }).press('Enter');
    const people = page.getByTestId('bot-people');
    await expect(people.getByRole('heading', { name: `${name}: people and other bots` })).toBeFocused({ timeout: 30_000 });
    await expect(people.getByRole('list', { name: 'Shared with' })).toContainText('Runs the bot');
    const change = people.getByRole('button', { name: new RegExp(`^Change the connection with ${other} on `) });
    for (const box of ['This bot may ask it', 'Files may go along']) {
      await change.press('Enter');
      await people.getByRole('checkbox', { name: box }).press('Space');
      if (box === 'This bot may ask it') await shot('connection');
      await people.getByRole('button', { name: 'Save' }).press('Enter');
      await expect(people.getByRole('status')).toHaveText('Saved. It counts from the next request.');
      await expect(people.getByRole('button', { name: 'Save' })).toHaveCount(0);
    }
    await expect(people.getByRole('list', { name: 'Other bots' })).toContainText('this bot may ask it · with files');
    await people.getByRole('button', { name: 'Share with somebody' }).press('Enter');
    await expect(people.getByRole('form', { name: `Share ${name}` })).toContainText('Nobody to choose yet.');
    await shot('people');
    await fits();
    expect(errors).toEqual([]);
    await context.close();
  });
}
