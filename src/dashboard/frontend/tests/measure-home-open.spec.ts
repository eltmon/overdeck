// playwright-ci: exclude measurement branch only (PAN-7210)
/**
 * PAN-7160 WI-14: attachment uploads in a real browser. The unit tests replace
 * XMLHttpRequest (`src/test-setup.ts`), so only these cases run the real one:
 * the 15-second limit, the automatic retry, Retry, the waiting send, a cancel
 * and the progress percentage.
 *
 * Runs against an isolated dashboard; `npm run build` first. Time limits use
 * `page.clock`, never 15 real seconds. To save the state screenshots:
 *
 *   cd src/dashboard/frontend && UPLOAD_SCREENSHOT_DIR=<dir> \
 *     npx playwright test tests/pan-7160-attachment-upload.spec.ts -g png
 */
import path from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(60_000);
test.use({ viewport: { width: 900, height: 700 } });

const CONVERSATION = {
  id: 7160,
  name: 'conv-7160-uploads',
  title: 'Uploads',
  tmuxSession: 'conv-7160-uploads',
  status: 'active',
  cwd: '/repos/overdeck',
  sessionAlive: true,
  harness: 'claude-code',
  model: 'claude-opus-5-5',
};
const STORED = '/home/dev/.overdeck/conversation-attachments/conv-7160-uploads/a1.png';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

type Theme = 'light' | 'dark';
type UploadAnswer = 'hold' | 'store' | 'reset' | 'server';

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

interface Harness {
  /** What the next upload requests get; 'server' lets them reach the real server. */
  answer: UploadAnswer;
  healthy: boolean;
  uploads: number;
  /** Texts of the message POSTs. */
  messages: string[];
  /** Bodies of the conversation creates. */
  creates: Array<Record<string, unknown>>;
  /** Answer every held upload with a stored path. */
  release: () => Promise<void>;
}

async function setUp(page: Page, theme: Theme = 'light'): Promise<Harness> {
  const held: Route[] = [];
  const store = (route: Route) => route.fulfill({ json: { path: STORED } });
  const harness: Harness = {
    answer: 'hold', healthy: true, uploads: 0, messages: [], creates: [],
    release: async () => { for (const route of held.splice(0)) await store(route); },
  };

  await page.addInitScript((value) => {
    localStorage.setItem('overdeck.ui.theme', value);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, theme);
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());

  await page.route('**/api/conversations', (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    harness.creates.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: CONVERSATION });
  });
  await page.route(`**/api/conversations/${CONVERSATION.id}`, (route) => route.fulfill({ json: CONVERSATION }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/conversations/${CONVERSATION.name}/**`, (route) => {
    const request = route.request();
    if (request.url().endsWith('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false } });
    if (request.url().endsWith('/kickoff')) return route.fulfill({ json: { held: false } });
    if (request.url().endsWith('/message') && request.method() === 'POST') {
      harness.messages.push((request.postDataJSON() as { message: string }).message);
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: [] });
  });
  await page.route('**/api/health', (route) => (harness.healthy
    ? route.fulfill({ json: { status: 'ok' } })
    : route.fulfill({ status: 502, contentType: 'text/html', body: '<html>Bad gateway</html>' })));
  await page.route('**/upload-image', (route) => {
    harness.uploads += 1;
    if (harness.answer === 'server') return route.continue();
    if (harness.answer === 'store') return store(route);
    if (harness.answer === 'reset') return route.abort('connectionreset');
    held.push(route);
    return undefined;
  });
  return harness;
}

const editorOf = (page: Page) => page.locator('[data-composer-editor] [contenteditable]');
const waitingRow = (page: Page) => page.getByText('Waiting for 1 upload, then sending');

async function openConversation(page: Page): Promise<void> {
  await page.goto(`${dashboard.baseUrl}/popout/conversation/${CONVERSATION.id}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('conversation-composer-card')).toBeVisible({ timeout: 30_000 });
}

async function openHome(page: Page): Promise<void> {
  await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('home-composer-card')).toBeVisible({ timeout: 30_000 });
}

/** Attaches a file on either composer and waits for its request. */
async function attach(page: Page, harness: Harness, buffer = PNG): Promise<void> {
  const before = harness.uploads;
  await page.locator('[data-testid$="composer-attach-input"]').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer });
  await expect.poll(() => harness.uploads).toBe(before + 1);
}

/** Moves the page clock in one-second steps, so a health check in between can still be answered in time. */
async function pass(page: Page, seconds: number): Promise<void> {
  for (let i = 0; i < seconds; i++) await page.clock.runFor(1_000);
}

/** Two attempts that are never answered: the card ends as failed. */
async function stallTwice(page: Page, harness: Harness): Promise<void> {
  await expect(page.getByText(/^(Uploading|Saving)/)).toBeVisible();
  await pass(page, 15);
  await expect.poll(() => harness.uploads).toBe(2);
  await expect(page.getByText(/^(Retrying|Saving)/)).toBeVisible();
  await pass(page, 15);
  await expect(page.getByText('Upload failed')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry upload of shot.png' })).toBeVisible();
  expect(harness.uploads).toBe(2);
}


/** What the test process sees from the send on. The page itself is never asked. */
function watch(page: Page) {
  const t0 = Date.now();
  const events: string[] = [];
  const note = (text: string) => { if (events.length < 400) events.push(`${Date.now() - t0} ${text}`); };
  const short = (url: string) => url.replace(/^https?:\/\/[^/]+/, '').slice(0, 90);
  page.on('request', (r) => note(`request ${r.isNavigationRequest() ? 'DOCUMENT ' : ''}${r.method()} ${short(r.url())}`));
  page.on('requestfinished', (r) => note(`finished ${r.method()} ${short(r.url())}`));
  page.on('requestfailed', (r) => note(`failed ${r.method()} ${short(r.url())} ${r.failure()?.errorText}`));
  page.on('framenavigated', (f) => note(`NAVIGATED ${short(f.url())}`));
  page.on('domcontentloaded', () => note('DOMCONTENTLOADED'));
  page.on('crash', () => note('CRASH'));
  page.on('console', (m) => { if (m.type() === 'error') note(`console ${m.text().slice(0, 120)}`); });
  return { events, note };
}

const within = async <T,>(work: Promise<T>, ms: number): Promise<T | 'NO ANSWER'> => {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<'NO ANSWER'>((resolve) => { timer = setTimeout(() => resolve('NO ANSWER'), ms); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
};

/** Asks the browser process, not the page: CPU seconds per process, twice, and the open targets. */
async function record(page: Page, seen: ReturnType<typeof watch>): Promise<void> {
  const result: Record<string, unknown> = {};
  const browser = page.context().browser()!;
  const cdp = await browser.newBrowserCDPSession();
  const cpu = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(({ type, id, cpuTime }) => ({ type, id, cpuTime }));
  const first = await within(cpu(), 5_000);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const second = await within(cpu(), 5_000);
  if (first !== 'NO ANSWER' && second !== 'NO ANSWER') {
    result['cpuSecondsIn3s'] = second.map(({ type, id, cpuTime }) => `${type}:${id}:${(cpuTime - (first.find((p) => p.id === id)?.cpuTime ?? 0)).toFixed(2)}`);
  } else result['cpuSecondsIn3s'] = 'NO ANSWER';
  result['targets'] = await within(cdp.send('Target.getTargets').then(({ targetInfos }) => targetInfos.map(({ type, url }) => `${type} ${url}`)), 5_000);
  result['evaluate'] = await within(page.evaluate(() => location.pathname).catch((e: Error) => `error ${e.message.slice(0, 200)}`), 5_000);
  const other = await within(page.context().newPage().then(async (p) => { const v = await p.evaluate(() => 1 + 1); await p.close(); return v; }).catch((e: Error) => e.message.slice(0, 200)), 8_000);
  result['anotherPage'] = other;
  result['events'] = seen.events;
  await test.info().attach('RECORD', { body: JSON.stringify(result, null, 1), contentType: 'application/json' });
}

const FORM = process.env.MEASURE_FORM;

test(`Home send, ${FORM} form`, async ({ page }) => {
  const harness = await setUp(page);
  await page.clock.install();
  await openHome(page);
  await attach(page, harness);
  await stallTwice(page, harness);
  await editorOf(page).click();
  await page.keyboard.type('start without it');
  const seen = watch(page);
  await page.getByRole('button', { name: 'Send without it' }).click();
  await expect.poll(() => harness.creates.length).toBe(1);
  seen.note('CREATE SEEN');
  let opened: unknown = 'not awaited';
  if (FORM === 'current') {
    opened = await page.waitForURL(`**/conv/${CONVERSATION.name}`, { waitUntil: 'domcontentloaded', timeout: 20_000 }).then(() => 'opened', (e: Error) => `NOT OPENED ${e.message.slice(0, 200)}`);
    seen.note(String(opened).slice(0, 60));
  }
  seen.note('UNROUTE');
  const unrouted = await within(page.unrouteAll({ behavior: 'ignoreErrors' }).then(() => 'done'), 15_000);
  seen.note(`UNROUTE ${unrouted}`);
  if (unrouted === 'NO ANSWER' || (FORM === 'current' && opened !== 'opened')) {
    await record(page, seen);
    throw new Error(`HUNG form=${FORM} opened=${String(opened)} unroute=${unrouted}`);
  }
});
