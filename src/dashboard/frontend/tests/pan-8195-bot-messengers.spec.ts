/**
 * PAN-8195 WI-3: the setup of a Telegram and a Discord bot, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway `OVERDECK_HOME`. It is a
 * peer, so it receives and posts nothing. The bots are put into its database. What would ask Telegram or Discord is answered here, so
 * no request leaves the machine. All data is made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';

const SHOT_DIR = 'test-results/pan-8195';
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

const identity = (provider: 'telegram' | 'discord', id: string, name: string) => ({
  provider, installationId: id, binding: null, username: `@${name.toLowerCase()}_bot`, name, link: provider === 'telegram' ? `https://t.me/${name.toLowerCase()}_bot` : 'https://discord.com/oauth2/authorize?client_id=1',
  checks: [{ label: 'Read direct messages and answer them', isOk: true, hint: null }, { label: 'Anybody can add it to their server', isOk: false, hint: 'Switch off Public Bot for it in the Discord Developer Portal.' }],
});

/** A Discord bot with an owner, a person, a channel and a role. */
async function seed(id: string, name: string): Promise<void> {
  const records = await import('../../../lib/overdeck/managed-bot-messenger-records.js');
  const ref = { provider: 'discord', installationId: id } as const;
  const at = Date.now();
  const made = records.saveManagedBotMessenger(identity('discord', id, name), { id: 'made-up-host', label: 'Desk' }, null, { id: `seed-${id}`, fingerprint: id }, at);
  expect(made.kind, 'the seeded bot').toBe('saved');
  for (const [purpose, person] of [['owner', { id: '11', label: 'Ada' }], ['person', { id: '12', label: 'Grace with quite a long name for a phone' }]] as const) {
    records.useManagedBotMessengerCode(ref, records.makeManagedBotMessengerCode(ref, purpose, at + 60_000, at), person, at);
  }
  records.setManagedBotMessengerServer(ref, '900000000000000001', { label: 'Lab', channels: [{ id: '900000000000000001/900000000000000002', label: '#general (Lab)' }], roles: [{ id: 'role:900000000000000001:3', label: '@Team (Lab)' }] }, at);
}

/** Every request that changes something, and the answers that the two services would have given. */
async function withoutServices(page: Page, sent: string[]): Promise<void> {
  await page.route('**/api/managed-bots/messengers/check', (route) => route.fulfill({ json: { ...identity('telegram', '42', 'Helper'), webhook: { host: 'bots.example.com', pending: 2 }, isConnected: false, hostLabel: 'Desk' } }));
  await page.route('**/api/managed-bots/messengers', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 503, json: { error: 'Telegram could not be reached. Try again.', code: 'service-offline' } }) : route.fallback()));
  await page.route('**/api/managed-bots/messengers/*/test', (route) => route.fulfill({ json: { test: { sentTo: 'Ada', as: 'discord:1', from: 'Desk' } } }));
  page.on('request', (request) => { if (request.method() !== 'GET' && request.url().includes('/api/managed-bots')) sent.push(decodeURIComponent(new URL(request.url()).pathname).replace('/api/managed-bots/messengers', '')); });
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width, id } of [{ name: 'Wide', width: 1280, id: '900000000000000101' }, { name: 'Narrow', width: 390, id: '900000000000000102' }]) {
  test(`${name}: check a token, set up, invite and disconnect a bot at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    const sent: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const fits = async (root: ReturnType<Page['getByTestId']>) => {
      expect(await isTooWide(page)).toBeLessThanOrEqual(0);
      if (width < 768) for (const button of await root.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    };
    const list = page.getByTestId('bot-messengers');
    await withoutServices(page, sent);

    await page.goto(`${dashboard!.baseUrl}/bots?view=accounts`, { waitUntil: 'domcontentloaded' });
    await expect(list.getByRole('button', { name: 'Connect a chat app' })).toBeVisible({ timeout: 30_000 });
    await shot('empty');

    // A token is checked before anything changes, only with the keyboard.
    await list.getByRole('button', { name: 'Connect a chat app' }).press('Enter');
    const form = page.getByRole('form', { name: 'Connect a chat app' });
    await expect(form.getByRole('combobox', { name: 'Service' })).toBeFocused();
    await form.getByLabel('Token', { exact: true }).fill('a-made-up-token');
    await form.getByLabel('Token', { exact: true }).press('Enter');
    const found = form.getByRole('group', { name: 'Whose token this is' });
    await expect(found).toBeFocused();
    await expect(found).toContainText('Helper (@helper_bot) in Telegram');
    await found.getByRole('checkbox', { name: 'Stop sending them to bots.example.com' }).press('Space');
    await shot('check');
    await fits(page.getByTestId('bot-messenger'));
    await form.getByRole('button', { name: 'Connect' }).press('Enter');
    await expect(form.getByRole('alert')).toContainText('Telegram could not be reached. Try again.');
    await expect(form.getByLabel('Token', { exact: true })).toHaveValue('a-made-up-token');
    expect(sent).toEqual(['/check', '']);

    // From here on the real server answers, apart from the test message.
    await seed(id, name);
    await page.getByRole('button', { name: 'Back to Connected accounts' }).press('Enter');
    await list.getByRole('button', { name: `Set up ${name} in Discord` }).press('Enter');
    const board = page.getByTestId('bot-messenger');
    await expect(board.getByRole('heading', { level: 1, name: `${name} in Discord` })).toBeFocused();
    const facts = board.getByTestId('bot-messenger-facts');
    await expect(facts).toContainText('Linked as Ada');
    await expect(facts).toContainText('Only you, in Overdeck.');
    await board.getByRole('button', { name: 'Send me a test' }).press('Enter');
    await expect(board.getByText('The test was sent to Ada from Desk, and to nobody else.')).toBeInViewport();
    await board.getByRole('button', { name: 'Invite somebody' }).press('Enter');
    const link = board.getByRole('group', { name: 'Link for somebody else' });
    await expect(link).toBeFocused();
    await expect(link).toContainText(/link [\w-]{16,}/);
    await shot('setup');
    await fits(board);

    await board.getByRole('button', { name: 'Connect a bot to it' }).press('Enter');
    await expect(page.getByText('Connect a bot to an account')).toBeVisible();
    await page.getByRole('button', { name: 'Back to Connected accounts' }).press('Enter');
    await list.getByRole('button', { name: `Set up ${name} in Discord` }).press('Enter');

    await board.getByRole('button', { name: /^Take off: Grace/ }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Take off' }).press('Enter');
    await expect(facts).toContainText('Nobody but you', { timeout: 15_000 });

    await context.setOffline(true);
    await expect(board.getByRole('alert').filter({ hasText: 'This page may be old.' })).toBeVisible({ timeout: 20_000 });
    await expect(facts).toBeVisible();
    await shot('offline');
    await context.setOffline(false);
    await board.getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(board.getByText('This page may be old.')).toHaveCount(0, { timeout: 20_000 });

    await board.getByRole('button', { name: `Disconnect ${name} in Discord` }).press('Enter');
    const question = page.getByRole('alertdialog');
    await expect(question).toContainText('what waits to be sent is not sent');
    await question.getByRole('button', { name: 'Disconnect' }).press('Enter');
    await expect(board.getByText('Its token was deleted here')).toBeVisible({ timeout: 15_000 });
    await expect(facts).toHaveCount(0);
    await shot('disconnected');
    expect(errors).toEqual([]);
    await closeContextQuietly(context);
  });
}
