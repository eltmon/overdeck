/**
 * PAN-8194 WI-4: the accounts that managed bots answer in, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway `OVERDECK_HOME`. That
 * home has no connected account, so the test puts a made-up Slack workspace and its channels into the answers that list them, and
 * answers the preview itself. Everything else is the real server. It is a peer, so it posts nothing. All data is made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

const SHOT_DIR = 'test-results/pan-8194';
const ACCOUNT = { provider: 'slack', installationId: 'T1', label: 'Slack: Acme', postsAs: '@Overdeck', people: [{ id: 'U0ADA', label: 'Ada' }, { id: 'U0BOB', label: 'Bob' }] };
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

/** Two bots, the first of them behind the Slack workspace, with an answer that arrived and a file that may not go. */
async function seed(name: string): Promise<void> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { insertManagedBotGrant } = await import('../../../lib/overdeck/managed-bot-authority-records.js');
  const routes = await import('../../../lib/overdeck/managed-bot-route-records.js');
  const deliveries = await import('../../../lib/overdeck/managed-bot-route-deliveries.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  const hex = (text: string) => Buffer.from(`${name}${text}`.toLowerCase().padEnd(16, '-')).toString('hex').slice(0, 32);
  const at = Date.now();
  const op = (what: string) => ({ id: `seed-${name.toLowerCase()}-${what}`, fingerprint: what });
  for (const title of [name, `${name}docs`]) {
    insertManagedBot({
      id: `mb_${hex(title)}`, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: title.toLowerCase(), name: title, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
    }, op(title), at);
  }
  const routeId = `mbrt_${hex('r')}`;
  const person = { kind: 'chat' as const, id: 'slack/T1/U0ADA', label: 'Ada' };
  routes.insertManagedBotRoute({ id: routeId, botId: `mb_${hex(name)}`, hostId, provider: 'slack', installationId: 'T1', places: [{ id: 'C0DEV', label: '#dev' }], anywhere: true, projectKey: null, identity: null }, true, op('route'), at, () => {
    insertManagedBotGrant({ id: `mbg_${hex('g')}`, botId: `mb_${hex(name)}`, principal: person, rights: ['view', 'request', 'reply'], projects: [] }, null, at);
    return [`mbg_${hex('g')}`];
  });
  const turnId = `mbrn_${hex('t')}`;
  const stored = routes.acceptManagedBotRouteTurn({
    turnId, projectKey: null, threadId: `mbrb_${hex('h')}`, routeId, person, place: 'C0DEV', thread: '1700000000.000100', audience: 'place', eventId: `seed-${name}`, entryId: null, roomKey: 'T1|C0DEV-1700000000.000100', subject: null, head: null, title: 'News', text: 'What is new?',
  }, at);
  expect(stored, 'the seeded message').not.toBeNull();
  deliveries.addManagedBotRouteDeliveries({ id: turnId }, null, [{ artifact: 'answer', kind: 'answer', content: 'Words that stay in the chat.' }, { artifact: 'file:1', kind: 'file', content: 'mbf_1' }], at);
  for (const row of deliveries.listManagedBotRouteDeliveries(routeId, 9)) deliveries.moveManagedBotRouteDelivery(row.id, 'pending', row.kind === 'file' ? { state: 'blocked', code: 'no-access' } : { state: 'delivered' }, at);
}

/** Adds the made-up account to what the server lists. The requests in `sent` are all that could write. */
async function withAccount(page: Page, sent: string[], isOffline: () => boolean): Promise<void> {
  await page.route('**/api/managed-bots/routes', async (route) => {
    // Playwright would fetch it past a browser that is offline.
    if (isOffline()) return route.abort('internetdisconnected');
    const real = await fetchForRoute(route, (response) => response.json() as Promise<{ routes: object[] }>);
    if (real !== null) await route.fulfill({ json: { ...real.body, routes: real.body.routes.map((entry) => ({ ...entry, connection: ACCOUNT })), connections: [ACCOUNT], connectionsUnread: false } });
  });
  await page.route('**/api/anywhere/integrations/slack/T1/channels', (route) => route.fulfill({ json: { channels: [{ id: 'C0DEV', name: 'dev', isPrivate: false }, { id: 'C0OPS', name: 'a-channel-with-quite-a-long-name-for-a-phone', isPrivate: false }], truncated: false, channelProjects: {}, projects: [] } }));
  await page.route('**/routes/preview', (route) => route.fulfill({ json: { example: '@Overdeck @docs what changed since yesterday?', botName: 'Docs', hostLabel: 'Desk', postsAs: '@Overdeck', lines: ['Docs does the work on Desk.', 'The answer is posted in the same thread by @Overdeck.'] } }));
  page.on('request', (request) => { if (request.method() !== 'GET' && request.url().includes('/api/managed-bots')) sent.push(new URL(request.url()).pathname); });
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: read, preview, give over and disconnect an account at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    const sent: string[] = [];
    let isOffline = false;
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const board = page.getByTestId('bot-routes');

    if (name === 'Wide') {
      // The server as it is: nothing is connected.
      await page.goto(`${dashboard!.baseUrl}/bots?view=accounts`, { waitUntil: 'domcontentloaded' });
      await expect(board.getByText(/^No account is connected to this Overdeck yet\.|could not read all connected accounts/).first()).toBeVisible({ timeout: 30_000 });
      await shot('empty');
    }
    await seed(name);
    await withAccount(page, sent, () => isOffline);
    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Show accounts' }).press('Enter');
    await expect(board.getByRole('heading', { name: 'Connected accounts' })).toBeFocused({ timeout: 30_000 });

    const row = board.getByTestId('bot-route').filter({ has: page.getByRole('heading', { name: `${name} in Slack: Acme`, exact: true }) });
    await expect(row.getByTestId('bot-route-facts')).toContainText(`@${name.toLowerCase()}`);
    await expect(row.getByTestId('bot-route-facts')).toContainText('Ada');
    await row.getByRole('button', { name: `Show answers: ${name} in Slack: Acme` }).press('Enter');
    const answers = row.getByTestId('bot-route-delivery');
    await expect(answers).toHaveCount(2, { timeout: 15_000 });
    await expect(answers.nth(0)).toContainText('This person may not ask the bot any more.');
    await expect(answers.nth(1)).toHaveAttribute('data-state', 'delivered');
    await expect(row).not.toContainText('Words that stay in the chat.');
    await shot('accounts');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    if (width < 768) for (const button of await board.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // The preview, only with the keyboard.
    await board.getByRole('button', { name: 'Connect a bot' }).press('Enter');
    const form = page.getByRole('form', { name: 'Connect a bot' });
    await expect(form.getByRole('combobox', { name: 'Bot' })).toBeFocused();
    await form.getByRole('combobox', { name: 'Bot' }).selectOption({ label: `${name}docs (@${name.toLowerCase()}docs)` });
    await form.getByRole('checkbox', { name: 'Direct messages with Overdeck' }).press('Space');
    await expect(form.getByRole('checkbox', { name: 'Ada' })).toBeChecked();
    await form.getByRole('button', { name: 'Show what would happen' }).press('Enter');
    await expect(form.getByRole('region', { name: 'What would happen' })).toContainText('Nothing was sent and nothing was saved.');
    expect(sent).toEqual([expect.stringMatching(/\/routes\/preview$/)]);
    await shot('form');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    // The real server knows of no such account and says so.
    await form.getByRole('button', { name: 'Connect', exact: true }).press('Enter');
    await expect(form.getByRole('alert')).toContainText(/not connected to Overdeck now|could not read which accounts/);
    await form.getByRole('button', { name: 'Cancel' }).press('Enter');
    await expect(board.getByRole('heading', { name: 'Connected accounts' })).toBeFocused();

    await row.getByRole('button', { name: /^Give to another bot: Slack: Acme/ }).press('Enter');
    const other = row.getByRole('form', { name: 'Another bot for Slack: Acme' });
    await expect(other.getByRole('combobox', { name: 'Bot for new messages' })).toBeFocused();
    await other.getByRole('button', { name: 'Cancel' }).press('Enter');

    isOffline = true;
    await context.setOffline(true);
    await expect(board.getByRole('alert')).toContainText('This page may be old.', { timeout: 20_000 });
    await expect(row).toBeVisible();
    await shot('offline');
    isOffline = false;
    await context.setOffline(false);
    await board.getByRole('button', { name: 'Try again', exact: true }).press('Enter');
    await expect(board.getByRole('alert')).toHaveCount(0, { timeout: 20_000 });

    await row.getByRole('button', { name: `Disconnect ${name} in Slack: Acme` }).press('Enter');
    const question = page.getByRole('alertdialog');
    await expect(question).toContainText(`What ${name} has not sent there yet is not sent any more`);
    await question.getByRole('button', { name: 'Disconnect' }).press('Enter');
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    await expect(board.getByText(`${name} gets nothing from Slack: Acme any more.`)).toBeInViewport();
    expect(errors).toEqual([]);
    await closeContextQuietly(context);
  });
}
