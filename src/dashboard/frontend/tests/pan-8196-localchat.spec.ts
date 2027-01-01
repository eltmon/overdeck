/**
 * PAN-8196 WI-3: where a Lark connection and Messages run, and how the operator reconnects, tests and lets go of them, at desktop and phone
 * width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway `OVERDECK_HOME`. It is a
 * peer, so it receives and posts nothing. The connections are put into its database. What would ask Lark or macOS is answered here, so
 * no request leaves the machine. All data is made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';

const SHOT_DIR = 'test-results/pan-8196';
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

const identity = (id: string, name: string) => ({
  provider: 'lark' as const, installationId: id, username: `@${name}`, name, link: `https://applink.larksuite.com/client/bot/open?appId=${id}`,
  binding: { account: { id: 'tenant-1', label: 'Example company with quite a long name for a phone' }, self: 'ou_bot' }, checks: [{ label: 'Send messages', isOk: true, hint: null }],
});

/** A Lark app that another computer receives for, with an owner. */
async function seed(id: string, name: string): Promise<void> {
  const records = await import('../../../lib/overdeck/managed-bot-messenger-records.js');
  const ref = { provider: 'lark', installationId: id } as const;
  const at = Date.now();
  expect(records.saveManagedBotMessenger(identity(id, name), { id: 'made-up-host', label: 'Old desk' }, null, { id: `seed-${id}`, fingerprint: id }, at).kind, 'the seeded app').toBe('saved');
  records.useManagedBotMessengerCode(ref, records.makeManagedBotMessengerCode(ref, 'owner', at + 60_000, at), { id: 'ou_1', label: 'Ada' }, at);
  records.setManagedBotMessengerHealth(ref, 'host-missing');
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { label, width, id, name } of [{ label: 'Wide', width: 1280, id: 'cli_wide', name: 'Wide helper' }, { label: 'Narrow', width: 390, id: 'cli_narrow', name: 'Narrow helper' }]) {
  test(`${label}: Messages on another computer, reconnect, test and disconnect at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const fits = async (root: ReturnType<Page['getByTestId']>) => {
      expect(await isTooWide(page)).toBeLessThanOrEqual(0);
      if (width < 768) for (const button of await root.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    };
    let isMac = false;
    await page.route('**/api/managed-bots/messengers/check', async (route) => {
      const { provider } = route.request().postDataJSON() as { provider: string };
      if (provider === 'imessage' && !isMac) return route.fulfill({ status: 409, json: { error: 'Messages works only on a Mac, and this computer is none.', code: 'unsupported-host', macs: [{ environmentId: 'e1', label: 'Studio Mac' }] } });
      return route.fulfill({ json: { ...identity(id, name), webhook: null, isConnected: true, hostLabel: 'New desk' } });
    });
    // Only the answer of Lark is made up: the change goes into the database of the dashboard.
    await page.route('**/api/managed-bots/messengers', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      const records = await import('../../../lib/overdeck/managed-bot-messenger-records.js');
      const { version, operationId } = route.request().postDataJSON() as { version: number; operationId: string };
      const saved = records.saveManagedBotMessenger(identity(id, name), { id: 'this-host', label: 'New desk' }, version, { id: operationId, fingerprint: operationId }, Date.now());
      if (saved.kind !== 'saved') return route.fulfill({ status: 409, json: { error: 'Somebody changed this.', code: saved.kind } });
      records.setManagedBotMessengerHealth(saved.messenger, 'receiving');
      const view = { ...saved.messenger, health: 'receiving', people: [], places: [], roles: [], lastReceivedAt: null, connectedAt: new Date().toISOString() };
      return route.fulfill({ json: { messenger: view, replayed: false } });
    });
    await page.route('**/api/managed-bots/messengers/*/test', (route) => route.fulfill({ json: { test: { sentTo: 'Ada', as: `lark:${id}`, from: 'New desk' } } }));

    // Messages, on a computer that is no Mac.
    await page.goto(`${dashboard!.baseUrl}/bots?view=accounts`, { waitUntil: 'domcontentloaded' });
    const list = page.getByTestId('bot-messengers');
    await expect(list.getByRole('heading', { name: 'Chat apps on this computer' })).toBeVisible({ timeout: 30_000 });
    await shot('empty');
    await list.getByRole('button', { name: 'Connect a chat app' }).press('Enter');
    const form = page.getByRole('form', { name: 'Connect a chat app' });
    await expect(form.getByRole('combobox', { name: 'Service' })).toBeFocused();
    await form.getByRole('combobox', { name: 'Service' }).selectOption('imessage');
    await expect(form.getByRole('group', { name: 'Whose account does this Mac use in Messages?' })).toBeVisible();
    await form.getByRole('checkbox', { name: 'Overdeck may read and send in Messages on this Mac' }).press('Space');
    await form.getByRole('button', { name: 'Check this Mac' }).press('Enter');
    await expect(form.getByRole('alert')).toContainText('works only on a Mac');
    await expect(form.getByRole('list', { name: 'Linked Macs' })).toHaveText('Studio Mac');
    await shot('messages-no-mac');
    await fits(page.getByTestId('bot-messenger'));
    isMac = true;

    // A Lark app that another computer receives for.
    await seed(id, name);
    await page.getByRole('button', { name: 'Back to Connected accounts' }).press('Enter');
    await expect(list.getByText('On another computer')).toBeVisible({ timeout: 15_000 });
    await list.getByRole('button', { name: `Set up ${name} in Lark` }).press('Enter');
    const board = page.getByTestId('bot-messenger');
    await expect(board.getByRole('heading', { level: 1, name: `${name} in Lark` })).toBeFocused();
    const health = board.getByRole('region', { name: 'Where it runs' });
    await expect(health).toContainText('Overdeck moves nothing by itself.');
    await expect(board.getByRole('button', { name: 'Send me a test' })).toBeDisabled();
    await shot('host-missing');
    await fits(board);

    await health.getByRole('button', { name: 'Reconnect on this computer' }).press('Enter');
    const again = board.getByRole('form', { name: `New app secret for @${name}` });
    await expect(again.getByLabel('App ID')).toHaveValue(id);
    await again.getByLabel('App secret').fill('a-made-up-secret');
    await again.getByLabel('App secret').press('Enter');
    await expect(again.getByRole('group', { name: 'Whose app this is' })).toBeFocused();
    await shot('reconnect');
    await again.getByRole('button', { name: 'Use this app' }).press('Enter');
    await expect(board.getByText('New desk receives for it now.')).toBeVisible();
    await expect(health).toContainText('Runs onNew desk');
    await expect(health.getByRole('alert')).toHaveCount(0);

    await board.getByRole('button', { name: 'Send me a test' }).press('Enter');
    await expect(board.getByText('The test was sent to Ada from New desk, and to nobody else.')).toBeInViewport();
    await shot('receiving');
    await fits(board);

    await context.setOffline(true);
    await expect(board.getByRole('alert').filter({ hasText: 'This page may be old.' })).toBeVisible({ timeout: 20_000 });
    await expect(health).toBeVisible();
    await shot('offline');
    await context.setOffline(false);
    await board.getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(board.getByText('This page may be old.')).toHaveCount(0, { timeout: 20_000 });

    await board.getByRole('button', { name: `Disconnect ${name} in Lark` }).press('Enter');
    const question = page.getByRole('alertdialog');
    await expect(question).toContainText('only who wrote them and when is kept');
    await question.getByRole('button', { name: 'Disconnect' }).press('Enter');
    await expect(board.getByText('Its app secret was deleted here.')).toBeVisible({ timeout: 15_000 });
    await expect(health).toHaveCount(0);
    await shot('disconnected');
    expect(errors).toEqual([]);
    await closeContextQuietly(context);
  });
}
