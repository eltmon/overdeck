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

test.setTimeout(120_000);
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

test.afterEach(async ({ page }) => {
  // Measurement branch only: say what the page does when the cleanup hangs.
  const late = <T,>(work: Promise<T>, ms: number) => Promise.race([work.then((value) => ({ value }), (error) => ({ error: String(error) })), new Promise<'HUNG'>((done) => setTimeout(() => done('HUNG'), ms))]);
  const url = page.url();
  const cdp = await page.context().newCDPSession(page);
  const cleanup = page.unrouteAll({ behavior: 'ignoreErrors' });
  if (await late(cleanup, 10_000) !== 'HUNG') return;
  const facts: Record<string, unknown> = { urlBefore: url, urlNow: page.url() };
  facts.evaluate = await late(page.evaluate(() => document.readyState), 3_000);
  facts.rawEvaluate = await late(cdp.send('Runtime.evaluate', { expression: 'location.href + " " + document.readyState' }), 3_000);
  facts.fetchDisable = await late(cdp.send('Fetch.disable'), 3_000);
  facts.cache = await late(cdp.send('Network.setCacheDisabled', { cacheDisabled: false }), 3_000);
  const paused = new Promise<unknown>((done) => cdp.once('Debugger.paused', (event) => done(event.callFrames.slice(0, 12).map((frame) => `${frame.functionName}@${frame.url.split('/').pop()}:${frame.location.lineNumber}:${frame.location.columnNumber}`))));
  facts.debugger = await late(cdp.send('Debugger.enable'), 3_000);
  void cdp.send('Debugger.pause').catch(() => {});
  facts.stack = await late(paused, 3_000);
  facts.cleanupAfterAll = await late(cleanup, 5_000);
  console.log(`MEASURE-HUNG ${JSON.stringify(facts)}`);
  throw new Error(`cleanup hung ${JSON.stringify(facts)}`);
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

  if (process.env.MEASURE_GATE === 'off') await page.addInitScript(() => localStorage.setItem('measure:gate', 'off'));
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

test('an upload that is never answered is tried twice, fails after 30 s, and Retry uploads it', async ({ page }) => {
  const harness = await setUp(page);
  await page.clock.install();
  await openConversation(page);
  await attach(page, harness);
  await stallTwice(page, harness);

  harness.answer = 'store';
  await page.getByRole('button', { name: 'Retry upload of shot.png' }).click();
  await expect(page.getByText('Uploaded')).toBeVisible();
  expect(harness.uploads).toBe(3);
});

test('Enter waits for the upload, then sends one message with the path and the text', async ({ page }) => {
  const harness = await setUp(page);
  await openConversation(page);
  await attach(page, harness);
  await editorOf(page).click();
  await page.keyboard.type('what is this?');
  await page.keyboard.press('Enter');
  await expect(waitingRow(page)).toBeVisible();
  await page.keyboard.press('Enter');
  expect(harness.messages).toEqual([]);

  await harness.release();
  await expect.poll(() => harness.messages).toEqual([`@${STORED}\nwhat is this?`]);
  await expect(editorOf(page)).toHaveText('');
  await expect(waitingRow(page)).toHaveCount(0);

  // The box takes text again, with the focus it had before the wait.
  await page.keyboard.type('next');
  await expect(editorOf(page)).toHaveText('next');
  expect(harness.messages).toHaveLength(1);
});

test('the box is locked during the wait, and removing the card aborts the request', async ({ page }) => {
  const harness = await setUp(page);
  await openConversation(page);
  await attach(page, harness);
  await editorOf(page).click();
  await page.keyboard.type('just the text');
  await page.keyboard.press('Enter');
  await expect(waitingRow(page)).toBeVisible();
  await page.keyboard.type(' g p / more');
  await expect(editorOf(page)).toHaveText('just the text');
  await expect(waitingRow(page)).toBeVisible();

  const aborted = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/upload-image'));
  await page.getByTitle('Remove shot.png').click();
  expect((await aborted).failure()?.errorText).toBe('net::ERR_ABORTED');
  await expect.poll(() => harness.messages).toEqual(['just the text']);
  expect(harness.uploads).toBe(1);
});

test('a lost connection is retried once the server answers again', async ({ page }) => {
  const harness = await setUp(page);
  await page.clock.install();
  await openConversation(page);
  harness.answer = 'reset';
  harness.healthy = false;
  await attach(page, harness);
  await expect(page.getByText('Connection lost, retrying…')).toBeVisible();
  await pass(page, 6);
  await expect(page.getByText('Connection lost, retrying…')).toBeVisible();
  expect(harness.uploads).toBe(1);

  harness.answer = 'store';
  harness.healthy = true;
  await pass(page, 3);
  await expect(page.getByText('Uploaded')).toBeVisible();
  expect(harness.uploads).toBe(2);
});

test('Home: a failed upload can be left out of the first message', async ({ page }) => {
  const harness = await setUp(page);
  await page.clock.install();
  await openHome(page);
  await attach(page, harness);
  await stallTwice(page, harness);
  await editorOf(page).click();
  await page.keyboard.type('start without it');
  await page.getByRole('button', { name: 'Send without it' }).click();
  await expect.poll(() => harness.creates.length).toBe(1);
  expect(harness.creates[0]).toMatchObject({ message: 'start without it' });
  expect(harness.creates[0]).not.toHaveProperty('attachments');
  if (process.env.MEASURE_SETTLE === 'yes') await page.waitForURL(`**/conv/${CONVERSATION.name}`, { waitUntil: 'domcontentloaded' });
});

/** Sends a 4 MB file through a slow network to the real server, so the browser reports real progress. */
async function attachOverSlowNetwork(page: Page, harness: Harness): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 500_000 });
  harness.answer = 'server';
  await attach(page, harness, Buffer.concat([PNG, Buffer.alloc(4_000_000)]));
}

test('the card shows the percentage while the bytes move', async ({ page }) => {
  const harness = await setUp(page);
  await openConversation(page);
  await attachOverSlowNetwork(page, harness);
  const bar = page.getByRole('progressbar', { name: 'Uploading shot.png' });
  const percent = async () => Number(await bar.getAttribute('aria-valuenow'));
  await expect.poll(percent, { timeout: 15_000 }).toBeGreaterThan(5);
  await expect(page.getByText(/^Uploading \d+%$/)).toBeVisible();
  const earlier = await percent();
  await expect.poll(percent, { timeout: 15_000 }).toBeGreaterThan(earlier);
});

for (const theme of ['light', 'dark'] as const) {
  test(`png: upload states, ${theme} theme`, async ({ page }) => {
    const dir = process.env.UPLOAD_SCREENSHOT_DIR;
    const shoot = async (state: string) => {
      const file = `pan-7160-${state}-${theme}.png`;
      await page.getByTestId('conversation-composer-card').screenshot({
        path: dir ? path.join(dir, file) : test.info().outputPath(file), animations: 'disabled',
      });
    };
    const harness = await setUp(page, theme);
    await page.clock.install();
    await openConversation(page);
    await page.evaluate(() => document.fonts.ready);

    await attachOverSlowNetwork(page, harness);
    await expect(page.getByText(/^Uploading [1-9]\d%$/)).toBeVisible({ timeout: 15_000 });
    await shoot('uploading');
    await page.getByTitle('Remove shot.png').click();

    harness.uploads = 0;
    harness.answer = 'hold';
    await attach(page, harness);
    await editorOf(page).click();
    await page.keyboard.type('what is this?');
    await page.keyboard.press('Enter');
    await expect(waitingRow(page)).toBeVisible();
    await shoot('waiting');
    await page.getByRole('button', { name: 'Cancel sending' }).click();
    await pass(page, 15);
    await expect.poll(() => harness.uploads).toBe(2);
    await shoot('retrying');
    await pass(page, 15);
    await expect(page.getByText('Upload failed')).toBeVisible();
    // A second file the browser refuses for its size, to see the reason wrap.
    await page.getByTestId('composer-attach-input').setInputFiles({ name: 'a-very-long-screenshot-name.png', mimeType: 'image/png', buffer: Buffer.alloc(6_000_000) });
    await expect(page.getByText('Upload failed: Larger than the 5 MB limit')).toBeVisible();
    await shoot('failed');
  });
}
