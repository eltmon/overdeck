/**
 * PAN-7201: a question the Flywheel asked, answered from its Needs-you card on the Flywheel page
 * and at phone width, with "Accept 2 recommendations" and the screenshots of the card.
 *
 * On CI the page comes from an isolated dashboard (`npm run build` first). With
 * `PAN_7201_BASE_URL` set, it comes from that address instead, for example a Vite dev server.
 * Every API answer the page needs is mocked, so neither the operator's dashboard nor an agent
 * is reached; `agent-questions.test.ts` covers the real routes' rules.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Not test-results/: Playwright empties that folder at the start of every run.
const SHOT_DIR = path.resolve(HERE, '..', '..', '..', '..', 'docs', 'screenshots', 'pan-7201');
const STATUS = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8'));

interface Question { id: string; status: string; answer: string | null; title: string; [key: string]: unknown }

function question(id: string, title: string, over: Record<string, unknown> = {}): Question {
  return {
    id, title, askerKind: 'conversation', askerId: 'conv-flywheel', askerLabel: 'Flywheel', askerEnded: false, issueId: null,
    context: 'All 10 of its items shipped. Nothing else is linked to it.',
    choices: [
      { label: 'Keep it open', effect: 'It stays in the list, and I ask again when something changes.' },
      { label: 'Close it', effect: 'I close the epic and take it off the order book.' },
    ],
    recommended: 1, careful: false, link: null, allowFreeAnswer: true, askedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    status: 'open', answer: null, lastError: null, ...over,
  };
}

const ONE = () => [question('q-0000000a', 'Close epic PAN-5848?')];
const THREE = () => [
  ...ONE(),
  question('q-0000000b', 'Merge PAN-7185 before the release?', {
    context: 'It is approved and green. The release is cut tonight.', recommended: 0,
    choices: [{ label: 'Merge now', effect: 'It ships tonight.' }, { label: 'Wait', effect: 'It ships next week.' }],
  }),
  question('q-0000000c', 'Delete the 14 merged branches?', {
    context: 'Every one of them is on main.', careful: true, recommended: 0, allowFreeAnswer: false,
    choices: [{ label: 'Delete them', effect: 'They are removed here and on GitHub.' }, { label: 'Keep them', effect: 'Nothing changes.' }],
  }),
];

let baseUrl = process.env.PAN_7201_BASE_URL ?? '';
let dashboard: IsolatedDashboard | null = null;

test.beforeAll(async () => {
  if (baseUrl) return;
  dashboard = await startIsolatedDashboard();
  baseUrl = dashboard.baseUrl;
});
test.afterAll(async () => { await dashboard?.stop(); });

async function open(browser: Browser, route: string, opts: { questions: Question[]; phone?: boolean; dark?: boolean }): Promise<{ page: Page; answers: string[] }> {
  const context = await browser.newContext(opts.phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, colorScheme: opts.dark ? 'dark' : 'light' }
    : { viewport: { width: 1440, height: 1400 }, colorScheme: opts.dark ? 'dark' : 'light' });
  await context.addInitScript((theme) => {
    localStorage.setItem('overdeck.ui.theme', theme);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, opts.dark ? 'dark' : 'light');
  const page = await context.newPage();
  const answers: string[] = [];
  let questions = opts.questions;
  // No server is behind a dev server: every other read fails, as on a page that is offline. Only
  // paths that start with /api/, because Vite serves source files with /api/ in their path.
  if (process.env.PAN_7201_BASE_URL) await page.route((url) => url.pathname.startsWith('/api/'), (r) => r.fulfill({ status: 404, json: { error: 'not mocked' } }));
  await pollNeedsYouRoutes(page);
  await page.route('**/api/flywheel/status', (r) => r.fulfill({ json: { ...STATUS, lastTick: { ...STATUS.lastTick, needsYou: 'close epic PAN-5848? (q-0000000a)', needsYouItems: undefined } } }));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/dashboard/session', (r) => (process.env.PAN_7201_BASE_URL ? r.fulfill({ json: { csrfToken: 'csrf' } }) : r.fallback()));
  await page.route('**/api/questions', (r) => r.fulfill({ json: { questions, endedIds: [] } }));
  await page.route('**/api/questions/*/answer', (r) => {
    const id = new URL(r.request().url()).pathname.split('/')[3];
    const { answer } = r.request().postDataJSON() as { answer: string };
    answers.push(`${id}: ${answer}`);
    questions = questions.map((q) => (q.id === id ? { ...q, status: 'sent', answer } : q));
    return r.fulfill({ json: { id, status: 'sent' } });
  });
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('agent-question-card').first()).toBeVisible({ timeout: 30_000 });
  return { page, answers };
}

const card = (page: Page, id: string) => page.locator(`[data-question-id="${id}"]`).first();

for (const dark of [false, true]) {
  const theme = dark ? 'dark' : 'light';
  test(`one question on the Flywheel page, ${theme}`, async ({ browser }) => {
    const { page, answers } = await open(browser, '/flywheel', { questions: ONE(), dark });
    // The tick names the same question: one card, and no second row for the text.
    await expect(page.getByTestId('flywheel-needs-you')).toContainText('Needs you · 1');
    await card(page, 'q-0000000a').getByRole('button', { name: /Close epic/ }).click();
    const choices = card(page, 'q-0000000a').getByTestId('agent-question-choice');
    await expect(choices.first()).toContainText('Close it');
    await expect(choices.first()).toContainText('Recommended');
    // The arrow of an open card points straight down: a quarter turn.
    await expect(card(page, 'q-0000000a').locator('svg').first()).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)');
    await page.getByTestId('flywheel-needs-you').screenshot({ path: path.join(SHOT_DIR, `flywheel-one-${theme}.png`), animations: 'disabled' });
    await choices.first().click();
    await expect(card(page, 'q-0000000a').getByRole('status')).toContainText('Sent: Close it');
    expect(answers).toEqual(['q-0000000a: Close it']);
    await page.context().close();
  });

  test(`three questions and Accept all, ${theme}`, async ({ browser }) => {
    const { page, answers } = await open(browser, '/flywheel', { questions: THREE(), dark });
    const block = page.getByTestId('flywheel-needs-you');
    await block.getByRole('button', { name: 'Accept 2 recommendations' }).click();
    const list = block.getByTestId('accept-recommendations-list');
    await expect(list.getByRole('listitem')).toHaveCount(2);
    await expect(list).not.toContainText('Delete the 14');
    await expect(card(page, 'q-0000000c')).toContainText('Answer this one yourself');
    await card(page, 'q-0000000c').getByRole('button', { name: /Delete the 14/ }).click();
    await block.screenshot({ path: path.join(SHOT_DIR, `flywheel-three-${theme}.png`), animations: 'disabled' });
    await list.getByRole('button', { name: 'Send 2 answers' }).click();
    await expect(card(page, 'q-0000000b')).toContainText('Sent');
    expect(answers).toEqual(['q-0000000a: Close it', 'q-0000000b: Merge now']);
    await page.context().close();
  });
}

test('the card at phone width', async ({ browser }) => {
  const { page, answers } = await open(browser, '/m?tab=needs-you', { questions: THREE(), phone: true });
  const first = card(page, 'q-0000000a');
  await first.getByRole('button', { name: /Close epic/ }).tap();
  const choice = first.getByTestId('agent-question-choice').first();
  // Every control is large enough for a finger.
  for (const control of [choice, first.getByRole('button', { name: 'Send' }), page.getByTestId('accept-recommendations')]) {
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: path.join(SHOT_DIR, 'phone-three-light.png'), animations: 'disabled' });
  await choice.tap();
  await expect(first).toContainText('Sent');
  expect(answers).toEqual(['q-0000000a: Close it']);
  await page.context().close();
});
