/**
 * PAN-8411: a planned restart shows the amber line, never the red one, and a message written meanwhile is sent.
 *
 * The integration check of the restart notice: the notice comes from the real route of an **isolated** dashboard
 * (its own temp `OVERDECK_HOME` and port, no Deacon), which is then really stopped and started on the same port
 * and home. The spec posts the route itself: `stopDashboard` would write to the operator's real home.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * The fixture home cannot host a live conversation (that needs a harness), so the conversation list, transcript
 * and message `POST` are intercepted. The sign-in answer is passed on without `messageDelivery`, so the page
 * sends by that `POST` (PAN-8450); the spec still counts `/ws/rpc` sends, so that a second send cannot hide
 * there. The notice, the outage and the reconnect are real.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { connectionSign } from './fixtures/connection-sign.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import {
  expectSamePlace, expectWaiting, heldAnswer, messageRow, signInWithoutSocketSends, WAITING_SIZES,
} from './fixtures/waiting-message.js';

test.setTimeout(180_000);

const SHOTS = process.env.NOTICE_SCREENSHOT_DIR;
const AMBER = 'Overdeck is restarting';
const RED = "Can't reach the server";
// A negative id keeps the transcript on the HTTP path, which is answered below.
const CONVERSATION = {
  id: -8411, name: 'pan-8411-restart', tmuxSession: 'pan-8411-restart', title: 'Planned restart', status: 'active',
  cwd: '/tmp/pan-8411-restart', issueId: null, createdAt: '2027-01-01T08:00:00.000Z', endedAt: null,
  lastAttachedAt: '2027-01-01T08:00:00.000Z', sessionAlive: true, isFavorited: false, model: 'claude-opus-5-5', effort: 'high',
};

/**
 * A conversation taller than the screen (PAN-8450), so the timeline is scrolled to its end. In `finished` the
 * last turn has ended and "Working…" appears only when the message goes out; in `working` it is there already.
 */
type Transcript = 'none' | 'finished' | 'working';

function transcriptOf(kind: Transcript) {
  if (kind === 'none') return [];
  return Array.from({ length: 30 }, (_, index) => {
    const at = new Date(Date.now() - (30 - index) * 2_000).toISOString();
    const role = index % 2 === 0 ? 'user' : 'assistant';
    const open = kind === 'working' && index === 29;
    return { id: `m${index}`, role, text: `Line ${index} of a long conversation.`, createdAt: at, completedAt: role === 'assistant' && !open ? at : undefined };
  });
}

const CASES = [
  ...WAITING_SIZES.flatMap((size) => (['none', 'finished'] as const).map((transcript) => ({ size, transcript }))),
  // Only on a narrow screen is the waiting line longer than "Sending…".
  { size: WAITING_SIZES[1]!, transcript: 'working' as const },
];

/** The texts of the messages the page sent, on the socket or by POST. */
type Sent = string[];

let dashboard: IsolatedDashboard;

test.beforeEach(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterEach(async () => {
  await dashboard?.stop();
});

/** Open the conversation with a live stream, and record every text the message box ever says about an outage. */
async function openConversation(context: BrowserContext, sent: Sent, answer = Promise.resolve(), transcript: Transcript = 'none'): Promise<Page> {
  // One list for every read, so a read after the restart has nothing new.
  const history = transcriptOf(transcript);
  await signInWithoutSocketSends(context);
  await context.addInitScript(() => {
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    // A check at single moments would miss a short red line, so every change of the page is recorded.
    const seen: string[] = [];
    (window as unknown as { outageTexts: string[] }).outageTexts = seen;
    new MutationObserver(() => {
      const text = document.querySelector('[data-testid="composer-outage"]')?.textContent;
      if (text && seen.at(-1) !== text) seen.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await context.route('**/api/conversations', (route) => (
    route.request().method() === 'GET' ? route.fulfill({ json: [CONVERSATION] }) : route.fallback()
  ));
  await context.route('**/api/conversations/**', async (route) => {
    const request = route.request();
    const url = request.url();
    if (request.method() === 'POST' && url.endsWith('/message')) {
      sent.push((request.postDataJSON() as { message: string }).message);
      await answer;
      return route.fulfill({ json: {} });
    }
    if (url.includes('/pending-input')) return route.fulfill({ json: [] });
    if (url.includes('/messages')) return route.fulfill({ json: { messages: history, workLog: [], streaming: false } });
    if (url.includes('/diffs')) return route.fulfill({ json: { summaries: [] } });
    return route.fulfill({ json: CONVERSATION });
  });

  const page = await context.newPage();
  page.on('websocket', (ws) => ws.on('framesent', ({ payload }) => {
    type Frame = { tag?: string; payload?: { body?: { message?: string } } };
    for (const frame of [JSON.parse(String(payload))].flat() as Frame[]) {
      if (frame.tag === 'pan.deliverConversationMessage') sent.push(frame.payload?.body?.message ?? '');
    }
  }));
  await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION.id}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('conversation-composer-card')).toBeVisible({ timeout: 30_000 });
  await expect(connectionSign(page, 'none')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('status', { name: 'Loading conversation' })).toHaveCount(0, { timeout: 30_000 });
  // The app fetches some chunks when it is idle. One that fails because the server is stopped makes the page
  // reload afterwards (recovery.tsx), which a page that has been open for a while never does.
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(3_000);
  return page;
}

function outageTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { outageTexts: string[] }).outageTexts);
}

async function announceRestart(): Promise<void> {
  const tokenFile = join(dashboard.home, 'internal-token');
  const response = await fetch(`${dashboard.baseUrl}/api/system/restart-notice`, {
    method: 'POST',
    headers: existsSync(tokenFile) ? { 'x-overdeck-internal-token': readFileSync(tokenFile, 'utf8').trim() } : {},
  });
  expect(response.status).toBe(200);
}

async function shoot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

for (const { size, transcript } of CASES) {
  test(`shows the amber line through a planned restart and sends the message written meanwhile, at ${size.width} px, transcript ${transcript}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: size });
    try {
      const messages: Sent = [];
      const answer = heldAnswer();
      const page = await openConversation(context, messages, answer.released, transcript);
      const line = page.getByTestId('composer-outage');
      const sent = () => messages.filter((message) => message === 'held ping').length;

      await announceRestart();
      await expect(line).toContainText(AMBER);

      await dashboard.stop({ keepHome: true });
      await page.locator('[contenteditable="true"][aria-placeholder]').last().click();
      await page.keyboard.type('held ping');
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('messages-timeline-scroll').locator('..').getByText('held ping')).toBeVisible();
      expect(sent()).toBe(0);
      const name = transcript === 'none' ? String(size.width) : `${size.width}-${transcript}`;
      await shoot(page, `restarting-${name}`);
      const waiting = await expectWaiting(page, 'Goes out when Overdeck is back, in a few seconds');

      dashboard = await startIsolatedDashboard({ port: dashboard.port, home: dashboard.home });

      await expect.poll(sent, { timeout: 90_000 }).toBe(1);
      await expect(line).toHaveCount(0);
      await expectSamePlace(page, 'Sending…', waiting);
      answer.release();
      await expectSamePlace(page, 'Sent · waiting for transcript', waiting);
      // Time for a second send to show up before "exactly once" is asserted.
      await page.waitForTimeout(3_000);
      expect(sent()).toBe(1);
      await expect(messageRow(page)).toHaveCount(1);
      await shoot(page, `back-${name}`);
      const texts = await outageTexts(page);
      expect(texts.length).toBeGreaterThan(0);
      expect(texts.filter((text) => !text.startsWith(AMBER))).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test('shows the red line when the server stops without a notice', async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await openConversation(context, []);

    await dashboard.stop({ keepHome: true });

    await expect(page.getByTestId('composer-outage')).toContainText(RED, { timeout: 30_000 });
    expect((await outageTexts(page)).filter((text) => text.startsWith(AMBER))).toEqual([]);
    await shoot(page, 'unreachable');
  } finally {
    await context.close();
  }
});
