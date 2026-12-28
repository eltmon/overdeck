/**
 * PAN-7710: a request of the Flywheel, read and answered on its card, and the way from the card to
 * the paragraph that asks.
 *
 * On CI the page comes from an isolated dashboard (`npm run build` first). With
 * `PAN_7710_BASE_URL` set, it comes from that address instead, for example a Vite dev server.
 * Every API answer about the Flywheel is mocked, so nothing here reaches a real Flywheel.
 *
 * The `before-` pictures in docs/screenshots/pan-7710 are from the code before this change.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Browser, type Page } from '@playwright/test';
import { LONG_TICK_ITEM, LONG_TICK_MESSAGE, LONG_TICK_PASSAGE } from './fixtures/flywheel-long-tick.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
test.describe.configure({ mode: 'parallel' });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = path.resolve(HERE, '..', '..', '..', '..', 'docs', 'screenshots', 'pan-7710');
const STATUS = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8'));

const TICK_MESSAGE_ID = 'm-tick-1199';
const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const RAISED_AT = ago(90);
const OLDER_CURSOR = 'older-page';

interface Message { id: string; role: 'user' | 'assistant'; text: string; createdAt: string; completedAt?: string }

/** `count` short messages between `fromMinutes` and now, oldest first; user and assistant take turns. */
function chatter(prefix: string, count: number, fromMinutes: number): Message[] {
  return Array.from({ length: count }, (_, i) => {
    const createdAt = ago(fromMinutes - (i * (fromMinutes - 1)) / count);
    return i % 2 === 0
      ? { id: `${prefix}-${i}`, role: 'user', text: `Look at the pull requests again (${prefix} ${i}).`, createdAt }
      : { id: `${prefix}-${i}`, role: 'assistant', text: `Nothing changed since the last look (${prefix} ${i}).`, createdAt, completedAt: createdAt };
  });
}

const TICK: Message = { id: TICK_MESSAGE_ID, role: 'assistant', text: LONG_TICK_MESSAGE, createdAt: RAISED_AT, completedAt: RAISED_AT };

const CONVERSATION = {
  id: 42, name: 'conv-flywheel', title: 'Flywheel', tmuxSession: 'conv-flywheel', status: 'active', cwd: '/repos/overdeck',
  sessionAlive: true, harness: 'claude-code', model: 'claude-opus-5-5', createdAt: ago(600), issueId: null,
};

/** One Flywheel for every page of a test: what a page posts, the next read of any page returns, as from a transcript. */
interface Flywheel { sent: Array<{ clientMessageId: string; message: string }>; answer: { text: string; at: string } | null }
const flywheel = (): Flywheel => ({ sent: [], answer: null });

/** The status as the server sends it. */
function status(loop: Flywheel): unknown {
  return {
    ...STATUS,
    conversation: { ...STATUS.conversation, createdAt: CONVERSATION.createdAt },
    inFlight: [],
    lastTick: {
      tick: 1203, pick: null, phase: 'watch', inFlight: [], needsYou: LONG_TICK_ITEM, at: ago(2), messageId: 'm-tick-1203',
      needsYouItems: [{
        text: LONG_TICK_ITEM, firstRaisedTick: 1199, firstRaisedAt: RAISED_AT, firstRaisedMessageId: TICK_MESSAGE_ID, context: LONG_TICK_PASSAGE,
        ...(loop.answer ? { answer: loop.answer } : {}),
      }],
    },
  };
}

let baseUrl = process.env.PAN_7710_BASE_URL ?? '';
let dashboard: IsolatedDashboard | null = null;

test.beforeAll(async () => {
  // Not `if (baseUrl)`: one worker can run these hooks twice, and the address of the server that
  // `afterAll` stopped is still in the variable then.
  if (process.env.PAN_7710_BASE_URL) return;
  dashboard = await startIsolatedDashboard();
  baseUrl = dashboard.baseUrl;
});
test.afterAll(async () => { await dashboard?.stop(); });

interface OpenOptions { dark?: boolean; phone?: boolean; loop?: Flywheel; /** Only an older page holds the tick message. */ paged?: boolean }

async function open(browser: Browser, route: string, opts: OpenOptions = {}): Promise<Page> {
  const loop = opts.loop ?? flywheel();
  const theme = opts.dark ? 'dark' : 'light';
  const context = await browser.newContext({
    colorScheme: theme,
    ...(opts.phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 1000 } }),
  });
  await context.addInitScript((value) => {
    localStorage.setItem('overdeck.ui.theme', value);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    // The phone app plays its logo over the page once per session.
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, theme);
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`page error on ${route}: ${error.stack ?? error.message}`));
  // No server is behind a dev server: every read that is not mocked fails, as on a page that is offline.
  if (process.env.PAN_7710_BASE_URL) await page.route((url) => url.pathname.startsWith('/api/'), (r) => r.fulfill({ status: 404, json: { error: 'not mocked' } }));
  await pollNeedsYouRoutes(page);
  await page.route('**/api/flywheel/status', (r) => r.fulfill({ json: status(loop) }));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{ key: 'overdeck', name: 'overdeck', path: '/repos/overdeck' }] }));
  await page.route('**/api/questions', (r) => r.fulfill({ json: { questions: [], endedIds: [] } }));
  await page.route(/\/api\/conversations(\?.*)?$/, (r) => r.fulfill({ json: [CONVERSATION] }));
  await page.route('**/api/conversations/conv-flywheel/**', (r) => r.fulfill({ status: 404, json: { error: 'not mocked' } }));
  await page.route('**/api/dashboard/session', (r) => (process.env.PAN_7710_BASE_URL ? r.fulfill({ json: { csrfToken: 'csrf' } }) : r.fallback()));
  await page.route(/\/api\/conversations\/conv-flywheel\/messages(\?.*)?$/, async (r) => {
    const older = [...chatter('early', 10, 120), TICK];
    const newer = chatter('late', opts.paged ? 200 : 70, 80);
    if (!opts.paged) return r.fulfill({ json: { messages: [...older, ...newer], workLog: [], streaming: false } });
    if (!new URL(r.request().url()).searchParams.has('before')) {
      return r.fulfill({ json: { messages: newer, workLog: [], streaming: false, window: { hasOlder: true, cursor: OLDER_CURSOR } } });
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    return r.fulfill({ json: { messages: older, workLog: [], window: { hasOlder: false, cursor: null } } });
  });
  await page.route('**/api/conversations/conv-flywheel/message', (r) => {
    const body = r.request().postDataJSON() as Flywheel['sent'][number];
    loop.sent.push({ clientMessageId: body.clientMessageId, message: body.message });
    loop.answer = { text: body.message.split('\nAnswer: ')[1] ?? '', at: new Date().toISOString() };
    return r.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/conversations/conv-flywheel', (r) => r.fulfill({ json: CONVERSATION }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  return page;
}

const shot = (name: string): string => path.join(SHOT_DIR, `after-${name}.png`);
const item = (page: Page) => page.getByTestId('flywheel-needs-you-item').first();
const mark = (page: Page) => page.locator('[data-needs-you-passage]');
const jumpStatus = (page: Page) => item(page).getByTestId('flywheel-needs-you-jump-status');
const SENT = 'Sent, the Flywheel answers in its next look';

/** The conversation beside the card has loaded, and it is at its end. */
async function loaded(page: Page, last = 69): Promise<void> {
  await expect(item(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(`Nothing changed since the last look (late ${last}).`)).toBeVisible({ timeout: 20_000 });
}

async function expectPassageMarked(page: Page): Promise<void> {
  await expect(mark(page)).toBeVisible({ timeout: 20_000 });
  await expect(mark(page)).toHaveCount(1);
  await expect(mark(page)).toContainText('Should I start them?');
  await expect(mark(page)).toBeInViewport({ ratio: 1 });
}

for (const dark of [false, true]) {
  const theme = dark ? 'dark' : 'light';
  test(`the card shows the paragraph that asks, and Show message marks it beside the card, ${theme}`, async ({ browser }) => {
    const page = await open(browser, '/flywheel', { dark });
    await loaded(page);
    const text = item(page).getByTestId('flywheel-request-text');
    await expect(text).toHaveText("I'd like to have both fixed before strangers can install the apps. Neither has started. Should I start them?");
    await expect(text.locator('strong')).toHaveText('Should I start them?');
    await page.getByTestId('flywheel-needs-you').screenshot({ path: shot(`card-${theme}`), animations: 'disabled' });

    await item(page).getByTestId('flywheel-needs-you-jump').click();
    await expectPassageMarked(page);
    // The mark is a visible colour, not only an attribute.
    expect(await mark(page).evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    await page.screenshot({ path: shot(`after-click-${theme}`), animations: 'disabled' });
    expect(new URL(page.url()).pathname).toBe('/flywheel');
    await expect(item(page)).toBeVisible();
    await expect(mark(page)).toHaveCount(0, { timeout: 10_000 });
    await page.context().close();
  });
}

test('a message 200 messages up is found on an older page, and its paragraph is marked', async ({ browser }) => {
  const page = await open(browser, '/flywheel', { paged: true });
  await loaded(page, 199);
  await item(page).getByTestId('flywheel-needs-you-jump').click();
  await expect(jumpStatus(page)).toHaveText('Looking for the message…');
  await expectPassageMarked(page);
  await expect(jumpStatus(page)).toHaveCount(0);
  await page.context().close();
});

test('two pages that answer the same item send one id, and both show the answer', async ({ browser }) => {
  const loop = flywheel();
  const pages = await Promise.all([open(browser, '/flywheel', { loop }), open(browser, '/flywheel', { loop })]);
  await Promise.all(pages.map((page) => loaded(page)));
  const inputs = pages.map((page) => item(page).getByLabel('Your answer to the Flywheel'));
  await Promise.all(inputs.map((input) => input.fill('Yes, start both')));
  // Both hold an unanswered card, so both send: the door's receipt is what delivers one.
  await Promise.all(inputs.map((input) => input.press('Enter')));
  for (const page of pages) await expect(item(page).getByRole('status')).toHaveText(SENT);
  expect(loop.sent).toHaveLength(2);
  expect(loop.sent[0]).toEqual(loop.sent[1]);
  expect(loop.sent[0]!.message).toBe(`Operator answered your needs-you item:\n\nItem: ${LONG_TICK_ITEM}\nAnswer: Yes, start both`);

  const [first] = pages as [Page, Page];
  await first.getByTestId('flywheel-needs-you').screenshot({ path: shot('sent'), animations: 'disabled' });
  // The transcript holds the answer, so a page that starts anew shows it too.
  await first.reload({ waitUntil: 'domcontentloaded' });
  await expect(item(first).getByRole('status')).toHaveText(SENT, { timeout: 30_000 });
  await expect(item(first)).toContainText('Your answer: Yes, start both');
  for (const page of pages) await page.context().close();
});

test('Home shows the paragraph and sends the same message', async ({ browser }) => {
  const loop = flywheel();
  const page = await open(browser, '/', { loop });
  const row = page.locator('[data-needs-you-key^="flywheel:"]').first();
  await expect(row.getByTestId('flywheel-request-text')).toContainText('Should I start them?', { timeout: 30_000 });
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('home'), animations: 'disabled' });
  await row.getByLabel('Your answer to the Flywheel').fill('Yes');
  await row.getByRole('button', { name: 'Send' }).click();
  await expect(row.getByRole('status')).toHaveText(SENT);
  expect(loop.sent[0]).toMatchObject({ clientMessageId: expect.stringMatching(/^nya-\d+-[a-z0-9]+-0$/), message: expect.stringContaining('Answer: Yes') });

  // The Flywheel page of another tab shows it after its read.
  const other = await open(browser, '/flywheel', { loop });
  await expect(item(other).getByRole('status')).toHaveText(SENT, { timeout: 30_000 });
  await page.context().close();
  await other.context().close();
});

test('the phone list reads and answers the request at 390 px', async ({ browser }) => {
  const loop = flywheel();
  const page = await open(browser, '/m?tab=needs-you', { phone: true, loop });
  const row = page.locator('[data-needs-you-key^="flywheel:"]').first();
  await expect(row.getByTestId('flywheel-request-text')).toContainText('Should I start them?', { timeout: 30_000 });
  await expect(row).not.toContainText('Act on it from the desktop dashboard.');
  // The whole request can be read: its title is not cut.
  const title = row.getByText(LONG_TICK_ITEM);
  expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const input = row.getByLabel('Your answer to the Flywheel');
  await input.fill('Yes, start both');
  for (const control of [input, row.getByRole('button', { name: 'Send' })]) {
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  // iOS zooms into a page whose input is smaller.
  expect(await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await expect(page.locator('[data-component="logo-sting"]')).toHaveCount(0);
  await page.screenshot({ path: shot('phone'), animations: 'disabled' });
  await row.getByRole('button', { name: 'Send' }).tap();
  await expect(row.getByRole('status')).toHaveText(SENT);
  expect(loop.sent).toHaveLength(1);
  await page.context().close();
});
