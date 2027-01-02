// playwright-ci: exclude takes pictures for the operator; pan-8319-result.spec.ts has the checks
/**
 * PAN-8319: the simple conversation in pictures, beside the mockup of docs/design/pan-8158. `npm run build` first. The
 * pictures go to docs/design/pan-8158/step-5/<width>-<state>.png.
 *
 * The stand-in programs make the things, and the real viewer shows them. Text that is cut or that lies over other text
 * fails the run, and so does a word of the page that a person without programming would not know.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { badTexts } from './fixtures/bad-texts.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { startThingDashboard, talk, thing, type ThingDashboard } from './fixtures/simple-thing.js';
import { PAGE_ANSWER, TEXT_ANSWER } from './fixtures/stand-in-things.js';

const FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-8158/step-5');
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const PAGE = '[data-component="simple-conversation"]';
const STRANGE = /\b(coding agent|agent|repository|project|git|terminal|api key|command)s?\b/i;

test.setTimeout(240_000);

let dashboard: ThingDashboard | undefined;
test.beforeEach(() => { mkdirSync(FOLDER, { recursive: true }); });
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = undefined;
});

/** Sends the message from the first screen and returns the address of its conversation. */
async function make(browser: Browser, wish: string): Promise<string> {
  const page = await dashboard!.open(browser, '/', VIEWPORTS[0]);
  await dashboard!.ask(page, wish);
  const path = new URL(page.url()).pathname;
  await closeContextQuietly(page.context());
  return path;
}

/** One picture for each width, each on a page of its own. */
async function shoot(browser: Browser, path: string, state: string, seen: (page: Page) => Locator, act?: (page: Page) => Promise<void>): Promise<void> {
  for (const viewport of VIEWPORTS) {
    const page = await dashboard!.open(browser, path, viewport);
    await expect(seen(page)).toBeVisible({ timeout: 60_000 });
    await act?.(page);
    await page.evaluate(() => document.fonts.ready);
    expect(await badTexts(page, PAGE), state).toEqual([]);
    expect(await page.locator(PAGE).innerText(), state).not.toMatch(STRANGE);
    await page.screenshot({ path: join(FOLDER, `${viewport.width}-${state}.png`), animations: 'disabled', caret: 'hide' });
    await closeContextQuietly(page.context());
  }
}

/** The page in the viewer is painted. Its size follows the window, so it paints a second time. */
async function painted(page: Page): Promise<void> {
  await expect(thing(page).locator('canvas')).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_500);
}
const press = (page: Page, name: string) => thing(page).getByRole('button', { name, exact: true }).click();

test('a game and a web page', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8319-pictures');
  const { accounts } = dashboard;
  accounts.hold(true);
  const game = await make(browser, 'A small game with a spaceship');
  await shoot(browser, game, '01-working', (page) => talk(page).getByText('Making your game…'));
  accounts.hold(false);
  const ready = (page: Page) => talk(page).getByText('Your game is ready.');
  await shoot(browser, game, '02-ready', ready, painted);
  await shoot(browser, game, '03-playing', ready, async (page) => {
    await painted(page);
    await press(page, 'Play');
    await painted(page);
  });
  await shoot(browser, game, '04-change', ready, async (page) => {
    await painted(page);
    await press(page, 'Change something');
  });
  const page = await dashboard.open(browser, game, VIEWPORTS[0]);
  await press(page, 'Change something');
  await page.getByRole('button', { name: 'Make it slower' }).click();
  await expect(talk(page).getByText('Done.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await closeContextQuietly(page.context());
  await shoot(browser, game, '05-changed-files', (next) => talk(next).getByText('Done.', { exact: true }), async (next) => {
    await painted(next);
    await press(next, 'Show the files');
    await expect(thing(next).getByText('index.html')).toBeVisible();
  });
  const garden = await make(browser, 'A web page about my garden');
  await shoot(browser, garden, '06-web-page', (next) => talk(next).getByText(PAGE_ANSWER), painted);
});

test('no page, a failure, no viewer and a question', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8319-pictures', { viewer: false });
  const words = await make(browser, 'Three names for a story');
  await shoot(browser, words, '07-no-page', (page) => talk(page).getByText(TEXT_ANSWER));
  const fails = await make(browser, 'A game that fails');
  await shoot(browser, fails, '08-failure', (page) => talk(page).getByText(/^This did not work/));
  const game = await make(browser, 'A small game with a spaceship');
  await shoot(browser, game, '09-no-viewer', (page) => thing(page).getByText('You can open it in your browser.'));
  // Last, because its question opens a window over the page of every other conversation.
  const asks = await make(browser, 'A game, but ask me first');
  await shoot(browser, asks, '10-question', (page) => talk(page).getByText('Which color has the sky?'));
});
