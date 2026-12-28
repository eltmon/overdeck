/**
 * PAN-7710: a request of the Flywheel, read and answered on its card, and the way from the card to
 * the paragraph that asks.
 *
 * On CI the page comes from an isolated dashboard (`npm run build` first). With
 * `PAN_7710_BASE_URL` set, it comes from that address instead, for example a Vite dev server.
 * Every API answer about the Flywheel is mocked, so nothing here reaches a real Flywheel.
 *
 * `PAN_7710_SHOTS=before` was used once, on the code before this change, to write the `before-`
 * pictures. Do not use it again: the card it shows is gone.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Browser, type Page } from '@playwright/test';
import { LONG_TICK_ITEM, LONG_TICK_MESSAGE, LONG_TICK_OLD_CONTEXT, LONG_TICK_PASSAGE } from './fixtures/flywheel-long-tick.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
test.describe.configure({ mode: 'parallel' });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = path.resolve(HERE, '..', '..', '..', '..', 'docs', 'screenshots', 'pan-7710');
const STATUS = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8'));
const BEFORE = process.env.PAN_7710_SHOTS === 'before';
const PREFIX = BEFORE ? 'before' : 'after';

const TICK_MESSAGE_ID = 'm-tick-1199';
const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const RAISED_AT = ago(90);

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

/** The status as the server sends it: `before` with the choice of the old rule. */
function status(): unknown {
  return {
    ...STATUS,
    conversation: { ...STATUS.conversation, createdAt: CONVERSATION.createdAt },
    inFlight: [],
    lastTick: {
      tick: 1203, pick: null, phase: 'watch', inFlight: [], needsYou: LONG_TICK_ITEM, at: ago(2), messageId: 'm-tick-1203',
      needsYouItems: [{
        text: LONG_TICK_ITEM, firstRaisedTick: 1199, firstRaisedAt: RAISED_AT, firstRaisedMessageId: TICK_MESSAGE_ID,
        context: BEFORE ? LONG_TICK_OLD_CONTEXT : LONG_TICK_PASSAGE,
      }],
    },
  };
}

let baseUrl = process.env.PAN_7710_BASE_URL ?? '';
let dashboard: IsolatedDashboard | null = null;

test.beforeAll(async () => {
  if (baseUrl) return;
  dashboard = await startIsolatedDashboard();
  baseUrl = dashboard.baseUrl;
});
test.afterAll(async () => { await dashboard?.stop(); });

async function open(browser: Browser, route: string, opts: { dark?: boolean } = {}): Promise<Page> {
  const theme = opts.dark ? 'dark' : 'light';
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: theme });
  await context.addInitScript((value) => {
    localStorage.setItem('overdeck.ui.theme', value);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, theme);
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`page error on ${route}: ${error.stack ?? error.message}`));
  // No server is behind a dev server: every read that is not mocked fails, as on a page that is offline.
  if (process.env.PAN_7710_BASE_URL) await page.route((url) => url.pathname.startsWith('/api/'), (r) => r.fulfill({ status: 404, json: { error: 'not mocked' } }));
  await pollNeedsYouRoutes(page);
  await page.route('**/api/flywheel/status', (r) => r.fulfill({ json: status() }));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{ key: 'overdeck', name: 'overdeck', path: '/repos/overdeck' }] }));
  await page.route('**/api/questions', (r) => r.fulfill({ json: { questions: [], endedIds: [] } }));
  await page.route(/\/api\/conversations(\?.*)?$/, (r) => r.fulfill({ json: [CONVERSATION] }));
  await page.route('**/api/conversations/conv-flywheel/**', (r) => r.fulfill({ status: 404, json: { error: 'not mocked' } }));
  await page.route(/\/api\/conversations\/conv-flywheel\/messages(\?.*)?$/, (r) => r.fulfill({
    json: { messages: [...chatter('early', 10, 120), TICK, ...chatter('late', 70, 80)], workLog: [], streaming: false },
  }));
  await page.route('**/api/conversations/conv-flywheel', (r) => r.fulfill({ json: CONVERSATION }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  return page;
}

const shot = (name: string): string => path.join(SHOT_DIR, `${PREFIX}-${name}.png`);
const item = (page: Page) => page.getByTestId('flywheel-needs-you-item').first();

for (const dark of [false, true]) {
  const theme = dark ? 'dark' : 'light';
  test(`pictures of the card and of the jump, ${theme}`, async ({ browser }) => {
    const page = await open(browser, '/flywheel', { dark });
    await expect(item(page)).toBeVisible({ timeout: 30_000 });
    // The conversation beside the card has loaded, and it is at its end.
    await expect(page.getByText('Nothing changed since the last look (late 69).')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('flywheel-needs-you').screenshot({ path: shot(`card-${theme}`), animations: 'disabled' });

    await item(page).getByTestId('flywheel-needs-you-jump').click();
    await expect(page.locator('[data-needs-you-passage]')).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: shot(`after-click-${theme}`), animations: 'disabled' });
    await page.context().close();
  });
}
