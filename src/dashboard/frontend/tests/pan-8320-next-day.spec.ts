/**
 * PAN-8320: the whole first hour in one test, and what Home shows on the next day.
 *
 * Each journey has an isolated dashboard on a new home, the stand-in programs of `fixtures/stand-in-accounts.ts`, and
 * the real viewer, which also takes the pictures. The next day is a real restart: the conversations end, the server
 * starts again on the same home, and everything in the database is a day older.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { MadeThings } from '@overdeck/contracts';
import { nextTab, startThingDashboard, talk, thing, type ThingDashboard } from './fixtures/simple-thing.js';

const WISH = 'A small game with a spaceship';
const QUESTION = 'What would you like to make?';
const DESKTOP = { width: 1440, height: 900 };
const OLDER = ['Quiz', 'Garden plan', 'Star map', 'Letter', 'Recipe book', 'Word game'];

test.setTimeout(300_000);

let dashboard: ThingDashboard | undefined;
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = undefined;
});

const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true });
const tiles = (page: Page) => page.locator('[data-component="made-tile"]');
const tile = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
/** What the picture shows: how many colors, and the one in its corner, which is the sky of the game. */
const colorsOf = (picture: Locator) => picture.evaluate((element) => {
  const image = element as HTMLImageElement;
  if (!image.complete || image.naturalWidth === 0) return null;
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [image.naturalWidth, image.naturalHeight];
  const context = canvas.getContext('2d')!;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  const colors = new Set<number>();
  for (let at = 0; at < data.length; at += 4) colors.add((data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!);
  const last = data.length - 4;
  return { many: colors.size > 1, sky: data[last]! > data[last + 1]! ? 'purple' : 'blue' };
});

test('the first hour, and the next day after a restart', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8320', { signedIn: false });
  const { accounts, tabTitle } = dashboard;
  accounts.hold(true);
  const first = await dashboard.open(browser, '/', DESKTOP);
  await expect(title(first, QUESTION)).toBeVisible({ timeout: 60_000 });
  await first.getByTestId('home-composer-input').click();
  await first.keyboard.type(WISH);
  await first.keyboard.press('Enter');
  await expect(title(first, 'Which account do you have?')).toBeVisible({ timeout: 60_000 });
  await first.getByRole('button', { name: /^Continue with Claude/ }).click();
  await expect(title(first, 'Finish signing in in your browser')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => accounts.signIns('claude'), { timeout: 30_000 }).toEqual(['a page']);
  accounts.say('claude', 'works');

  await expect(first).toHaveURL(/\/conv\//, { timeout: 120_000 });
  await expect(talk(first).getByText('Making your game…')).toBeVisible({ timeout: 60_000 });
  const firstTab = nextTab(first);
  accounts.hold(false);
  await expect(talk(first).getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });
  const tab = await firstTab;
  await expect.poll(() => tabTitle(tab), { timeout: 30_000 }).toBe('Space game');
  await thing(first).getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => tabTitle(tab), { timeout: 30_000 }).toBe('Playing');
  await first.context().close();

  await dashboard.restart({ daysLater: 1 });

  const page = await dashboard.open(browser, '/', DESKTOP);
  await expect(title(page, 'Welcome back.')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('textbox', { name: QUESTION })).toBeFocused();
  await expect(tiles(page)).toHaveCount(1);
  await expect(tile(page, 'Space game Made yesterday Play')).toBeVisible();
  await expect(page.getByText('Kept on this computer')).toBeVisible();
  const picture = tiles(page).locator('img');
  await expect(picture).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => colorsOf(picture)).toEqual({ many: true, sky: 'blue' });
  const before = await picture.getAttribute('src');

  const secondTab = nextTab(page);
  await tile(page, 'Space game Made yesterday Play').click();
  await expect(page).toHaveURL(/\/conv\//);
  const live = await secondTab;
  await expect.poll(() => tabTitle(live), { timeout: 30_000 }).toBe('Space game');
  await thing(page).getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => tabTitle(live), { timeout: 30_000 }).toBe('Playing');

  await thing(page).getByRole('button', { name: 'Change something' }).click();
  await page.getByRole('button', { name: 'Make it slower' }).click();
  await expect(talk(page).getByText('Done.', { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(thing(page).getByRole('heading', { name: 'Space game 2' })).toBeVisible();
  expect(accounts.messages('claude')).toEqual([expect.stringContaining(WISH), 'Make it slower']);

  await page.getByRole('link', { name: 'Make something else' }).click();
  // The change is from today, but the person asked for the game yesterday.
  await expect(tile(page, 'Space game 2 Made yesterday Play')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => picture.getAttribute('src'), { timeout: 60_000 }).not.toBe(before);
  await expect.poll(() => colorsOf(picture), { timeout: 30_000 }).toEqual({ many: true, sky: 'purple' });
});

for (const viewport of [DESKTOP, { width: 390, height: 844 }]) {
  test(`each state of the list at ${viewport.width} px`, async ({ browser }) => {
    dashboard = await startThingDashboard('pan-8320');
    const { accounts, folder } = dashboard;
    const page = await dashboard.open(browser, '/', viewport);
    const home = async () => {
      await page.goto(`${dashboard!.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await expect(title(page, 'Welcome back.')).toBeVisible({ timeout: 60_000 });
    };
    await expect(title(page, QUESTION)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Made so far')).toHaveCount(0);

    accounts.hold(true);
    await dashboard.ask(page, WISH);
    await home();
    await expect(tile(page, `${WISH} Making your game…`)).toBeVisible({ timeout: 30_000 });
    accounts.hold(false);
    await expect(tile(page, 'Space game Made today Play')).toBeVisible({ timeout: 60_000 });
    await expect(tiles(page).locator('img')).toBeVisible({ timeout: 60_000 });

    await dashboard.restart({ daysLater: 0, older: OLDER });
    await home();
    await expect(tiles(page)).toHaveCount(6);
    await expect(tiles(page).first()).toContainText('Space game');
    await expect(tiles(page).nth(1)).toContainText('Quiz Made yesterday Open');
    await page.getByRole('button', { name: 'Show more' }).click();
    await expect(tiles(page)).toHaveCount(7);
    await expect(tiles(page).last()).toContainText('Word game');
    await expect(page.getByRole('button', { name: 'Show more' })).toHaveCount(0);
    await expect(tiles(page).locator('img')).toHaveCount(7, { timeout: 120_000 });

    rmSync(folder(WISH), { recursive: true });
    await expect(page.getByText('Space game')).toHaveCount(0, { timeout: 30_000 });
    await expect(tiles(page)).toHaveCount(6);

    await dashboard.ask(page, 'A game, but ask me first');
    await home();
    const asks = tile(page, 'A game but ask me first It has a question for you Answer');
    await expect(asks).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(/waits? for you/)).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: QUESTION })).toBeFocused();
    await asks.click();
    await talk(page).getByRole('button', { name: /Black/ }).click();
    await talk(page).getByRole('button', { name: /^Send/ }).first().click();
    await expect(talk(page).getByText(/^(Your game is ready|Done)\.$/)).toBeVisible({ timeout: 60_000 });
    await page.getByRole('link', { name: 'Make something else' }).click();
    await expect(tile(page, 'Space game Made today Play')).toBeVisible({ timeout: 60_000 });

    // The conversation of the folder that is gone stays.
    await page.getByRole('button', { name: 'Show everything' }).click();
    await expect(page.getByText('Made so far')).toHaveCount(0);
    await expect(title(page, 'Welcome back.')).toHaveCount(0);
    await page.goto(`${dashboard.baseUrl}/command-deck`, { waitUntil: 'domcontentloaded' });
    // On a narrow window the list is in a drawer.
    await expect(page.getByTestId('conversation-title').filter({ hasText: WISH }).first()).toBeAttached({ timeout: 60_000 });
  });
}

test('without the viewer the tile is plain, and no tab opens and nothing is downloaded', async ({ browser }) => {
  dashboard = await startThingDashboard('pan-8320', { viewer: false });
  const { get, root } = dashboard;
  const page = await dashboard.open(browser, '/', DESKTOP);
  await dashboard.ask(page, WISH);
  await expect(talk(page).getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });
  await page.getByRole('link', { name: 'Make something else' }).click();
  await expect(tile(page, 'Space game Made today Play')).toBeVisible({ timeout: 60_000 });
  const { things: [game] } = await (await get('/api/things')).json() as MadeThings;
  expect(game).toMatchObject({ name: 'Space game', picture: null, pictureComes: false });
  await expect(tiles(page).locator('img')).toHaveCount(0);
  expect(await (await get('/api/browser/tabs')).json()).toMatchObject({ tabs: [] });
  expect(readdirSync(join(root, 'no-viewer'))).toEqual([]);
});
