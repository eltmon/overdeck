// playwright-ci: exclude takes pictures for the operator; pan-8320-next-day.spec.ts has the checks
/**
 * PAN-8320: Home on the next day in pictures, beside the mockup of docs/design/pan-8158. `npm run build` first. The
 * pictures go to docs/design/pan-8158/step-6/<width>-<state>.png.
 *
 * The stand-in programs make the things, and the real viewer takes their pictures. Text that is cut or that lies over
 * other text fails the run, and so does a word of the page that a person without programming would not know.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { badTexts } from './fixtures/bad-texts.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { startThingDashboard, talk, thing, type ThingDashboard } from './fixtures/simple-thing.js';

const FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-8158/step-6');
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const PAGE = '[data-component="simple-home"], [data-component="simple-conversation"]';
const STRANGE = /\b(coding agent|agent|repository|project|git|terminal|api key|command)s?\b/i;
const WISH = 'A small game with a spaceship';
const OLDER = ['Quiz about animals', 'My garden', 'Star map', 'Letter to grandma', 'Recipe book', 'Word game'];

test.setTimeout(300_000);

let dashboard: ThingDashboard | undefined;
test.beforeEach(() => { mkdirSync(FOLDER, { recursive: true }); });
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = undefined;
});

/** Sends the message from the first screen, waits for `line` and returns the address of its conversation. */
async function make(browser: Browser, wish: string, line: string): Promise<string> {
  const page = await dashboard!.open(browser, '/', VIEWPORTS[0]);
  await dashboard!.ask(page, wish);
  await expect(talk(page).getByText(line)).toBeVisible({ timeout: 60_000 });
  const path = new URL(page.url()).pathname;
  await closeContextQuietly(page.context());
  return path;
}

/** One picture for each width, each on a page of its own, once `ready` is through. */
async function shoot(browser: Browser, path: string, state: string, ready: (page: Page) => Promise<void>): Promise<void> {
  for (const viewport of VIEWPORTS) {
    const page = await dashboard!.open(browser, path, viewport);
    await ready(page);
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    expect(await badTexts(page, PAGE), state).toEqual([]);
    expect(await page.locator(PAGE).innerText(), state).not.toMatch(STRANGE);
    await page.screenshot({ path: join(FOLDER, `${viewport.width}-${state}.png`), animations: 'disabled', caret: 'hide' });
    await closeContextQuietly(page.context());
  }
}

/** So many tiles, so many of them with a picture that has loaded, and this text in one of them. */
const shows = (tiles: number, pictures: number, text: string) => async (page: Page) => {
  const all = page.locator('[data-component="made-tile"]');
  await expect(all).toHaveCount(tiles, { timeout: 60_000 });
  await expect(all.filter({ hasText: text }).first()).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => all.locator('img').evaluateAll((images) => images.filter((image) => (image as HTMLImageElement).naturalWidth > 0).length), { timeout: 90_000 }).toBe(pictures);
};

test('the next day, seven things, and a folder that is gone', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8320-pictures');
  await shoot(browser, '/', '08-no-things', (page) => expect(page.getByText('You are signed in with Claude.')).toBeVisible({ timeout: 60_000 }));
  const game = await make(browser, WISH, 'Your game is ready.');
  await shoot(browser, game, '09-way-back', async (page) => {
    await expect(talk(page).getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });
    await expect(thing(page).locator('canvas')).toBeVisible({ timeout: 30_000 });
    // The size of the page follows the window, so it paints a second time.
    await page.waitForTimeout(1_500);
  });
  await dashboard.restart({ daysLater: 1 });
  await shoot(browser, '/', '01-next-day', shows(1, 1, 'Made yesterday'));
  await dashboard.restart({ daysLater: 0, older: OLDER });
  await shoot(browser, '/', '02-seven', shows(6, 6, 'Made yesterday'));
  await shoot(browser, '/', '03-seven-more', async (page) => {
    await shows(6, 6, 'Made yesterday')(page);
    await page.getByRole('button', { name: 'Show more' }).click();
    await shows(7, 7, 'Word game')(page);
    await page.getByText('Kept on this computer').scrollIntoViewIfNeeded();
  });
  for (const name of [WISH, ...OLDER.slice(1)]) rmSync(dashboard.folder(name), { recursive: true });
  await shoot(browser, '/', '07-folder-gone', shows(1, 1, 'Quiz about animals'));
});

test('one that is being made, one that asks, and no picture', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8320-pictures', { viewer: false });
  await make(browser, WISH, 'Your game is ready.');
  await dashboard.restart({ daysLater: 1 });
  await shoot(browser, '/', '06-no-picture', shows(1, 0, 'Made yesterday'));
  dashboard.accounts.hold(true);
  await make(browser, 'A web page about my garden', 'Making your page…');
  await shoot(browser, '/', '04-being-made', shows(2, 0, 'Making your page…'));
  dashboard.accounts.hold(false);
  await make(browser, 'A game, but ask me first', 'Which color has the sky?');
  await shoot(browser, '/', '05-question', shows(3, 0, 'It has a question for you'));
});
