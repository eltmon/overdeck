/**
 * PAN-8326: back to the simple view at any time, and the offer after a long time away, end to end.
 *
 * Each journey has an isolated dashboard on a home that the test fills before the start. The dates are data,
 * so no clock is faked. `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import type { HomeViewState } from '@overdeck/contracts';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { startLongAway, startOnHome, writeProjectHome } from './fixtures/long-away-home.js';
import { fakeNeedsYouFeeds, waitingQuestion } from './fixtures/needs-you-feeds.js';

const QUESTION = 'It has been a while. Would you like to start simple?';

test.setTimeout(240_000);

let root: string;
let dashboard: IsolatedDashboard | null = null;

test.beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'pan-8326-')); });
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = null;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function open(browser: Browser, address = '/'): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.goto(`${dashboard!.baseUrl}${address}`, { waitUntil: 'domcontentloaded' });
  return page;
}
const stateOf = async (): Promise<HomeViewState> => await (await fetch(`${dashboard!.baseUrl}/api/home-view`)).json() as HomeViewState;
const simpleHome = (page: Page) => page.locator('[data-component="simple-home"]');
const fullHome = (page: Page) => page.getByRole('heading', { name: 'How can I help you?' });
const offer = (page: Page) => page.getByRole('region', { name: QUESTION });

test('an Overdeck with a project goes to the simple view and back', async ({ browser }) => {
  writeProjectHome(root);
  dashboard = await startOnHome(root);
  const page = await open(browser);
  await expect(fullHome(page)).toBeVisible({ timeout: 60_000 });
  expect(await stateOf()).toMatchObject({ view: 'everything', choice: null, offerSimple: false });
  await expect(offer(page)).toHaveCount(0);

  const backToEverything = async () => {
    await expect(simpleHome(page)).toBeVisible({ timeout: 30_000 });
    await expect(page).toHaveURL(`${dashboard!.baseUrl}/`);
    await expect(simpleHome(page)).toContainText('You are signed in with Claude.', { timeout: 30_000 });
    await page.getByRole('button', { name: 'Show everything' }).click();
    await expect(fullHome(page)).toBeVisible({ timeout: 30_000 });
    expect((await stateOf()).choice?.view).toBe('everything');
  };
  await page.getByTestId('left-menu-help').click();
  await page.getByRole('menuitem', { name: 'Back to the simple view' }).click();
  await backToEverything();

  for (const words of ['simple view', 'first day']) {
    // From another page, so that it also has to open Home.
    await page.goto(`${dashboard.baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('left-menu-help')).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press('Control+k');
    await page.getByPlaceholder('Search Overdeck').fill(words);
    await page.getByRole('option', { name: /Back to the simple view/ }).click();
    await backToEverything();
  }

  // Questions that wait: one line in place of their windows, and a click on it opens the full view.
  await page.getByTestId('left-menu-help').click();
  await page.getByRole('menuitem', { name: 'Back to the simple view' }).click();
  await expect(simpleHome(page)).toBeVisible({ timeout: 30_000 });
  await fakeNeedsYouFeeds(page, { pendingInput: [waitingQuestion('garden'), waitingQuestion('game')] });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const line = page.getByRole('button', { name: '2 questions wait for you' });
  await expect(line).toBeVisible({ timeout: 30_000 });
  await expect(simpleHome(page)).toContainText('You are signed in with Claude.', { timeout: 30_000 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await line.click();
  await expect(fullHome(page)).toBeVisible({ timeout: 30_000 });
});

for (const [button, view] of [['Simple view', 'simple'], ['Keep everything', 'everything']] as const) {
  test(`after 61 days away Home asks, and "${button}" ends it for good`, async ({ browser }) => {
    dashboard = await startLongAway(root, 61);
    const page = await open(browser);
    const other = await open(browser);
    await expect(offer(page)).toBeVisible({ timeout: 60_000 });
    await expect(offer(other)).toBeVisible({ timeout: 60_000 });
    expect(await stateOf()).toMatchObject({ view: 'everything', offerSimple: true });

    const expectNoOffer = async (shown: Page) => {
      await expect(view === 'simple' ? simpleHome(shown) : fullHome(shown)).toBeVisible({ timeout: 60_000 });
      await expect(offer(shown)).toHaveCount(0, { timeout: 30_000 });
      expect(await stateOf()).toMatchObject({ view, choice: { view }, offerSimple: false });
    };
    await offer(page).getByRole('button', { name: button }).click();
    await expectNoOffer(page);
    // The other page gets it without a reload.
    await expectNoOffer(other);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expectNoOffer(page);

    const { port } = dashboard;
    await dashboard.stop({ keepHome: true });
    dashboard = await startOnHome(root, port);
    await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await expectNoOffer(page);
  });
}
