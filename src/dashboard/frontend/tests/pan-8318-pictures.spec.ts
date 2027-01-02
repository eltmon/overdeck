// playwright-ci: exclude takes pictures for the operator; pan-8318-own-folder.spec.ts has the checks
/**
 * PAN-8318: "Show the files" of a thing in pictures, beside the mockup of docs/design/pan-8158. `npm run build`
 * first. The pictures go to docs/design/pan-8158/step-4/<width>-<state>.png.
 *
 * The conversation is a real one of a stand-in program; the files in its folder are put there by this run.
 * Text that is cut or that lies over other text fails the run.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { badTexts } from './fixtures/bad-texts.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { endConversations, makeStandInAccounts, type StandInAccounts } from './fixtures/stand-in-accounts.js';
import { firstAnswer } from './fixtures/stand-in-things.js';

const FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-8158/step-4');
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
type Viewport = (typeof VIEWPORTS)[number];
const WISH = 'A small game with a spaceship';

test.setTimeout(240_000);

let root: string;
let accounts: StandInAccounts;
let dashboard: IsolatedDashboard | undefined;

test.beforeEach(() => {
  mkdirSync(FOLDER, { recursive: true });
  root = mkdtempSync(join(tmpdir(), 'pan-8318-pictures-'));
});
test.afterEach(async () => {
  if (dashboard) await endConversations(dashboard);
  await dashboard?.stop();
  dashboard = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function visit(browser: Browser, path: string, viewport: Viewport): Promise<Page> {
  const page = await (await browser.newContext({ viewport })).newPage();
  await page.goto(`${dashboard!.baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
  return page;
}

/** A dashboard with one thing that a message from the first screen made. Returns its conversation and folder. */
async function makeThing(browser: Browser, screen: boolean): Promise<{ id: string; folder: string }> {
  accounts = makeStandInAccounts(root, undefined, { screen });
  accounts.signIn('claude');
  dashboard = await startIsolatedDashboard({ simpleView: true, env: accounts.env });
  const page = await visit(browser, '/', VIEWPORTS[0]);
  await expect(page.getByText('You are signed in with Claude.')).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('home-composer-input').click();
  await page.keyboard.type(WISH);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/conv\/[^/?#]+/, { timeout: 120_000 });
  await expect(firstAnswer(page)).toBeVisible({ timeout: 60_000 });
  // The menu is in the full conversation (PAN-8319), and these pictures begin with an empty folder.
  await page.getByRole('button', { name: 'Show everything' }).click();
  await expect(page.getByTestId('topbar')).toBeVisible({ timeout: 30_000 });
  rmSync(join(accounts.env.HOME, 'Overdeck', WISH, 'index.html'));
  // The address names the conversation by its number, or for a moment by its name.
  const id = /\/conv\/([^/?#]+)/.exec(page.url())![1]!;
  await closeContextQuietly(page.context());
  return { id, folder: join(accounts.env.HOME, 'Overdeck', WISH) };
}

async function openMenu(page: Page): Promise<void> {
  await expect(firstAnswer(page)).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: /^More conversation actions/ }).click();
  await expect(page.getByTestId('conversation-menu-show-files')).toBeVisible();
}

async function shoot(page: Page, viewport: Viewport, state: string, scope?: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  if (scope) expect(await badTexts(page, scope), state).toEqual([]);
  await page.screenshot({ path: join(FOLDER, `${viewport.width}-${state}.png`), animations: 'disabled', caret: 'hide' });
}

/** The dialog of a fresh page, in the state that the folder is in now. */
async function shootDialog(browser: Browser, id: string, viewport: Viewport, state: string, words: string): Promise<void> {
  const page = await visit(browser, `/conv/${id}`, viewport);
  await openMenu(page);
  await page.getByTestId('conversation-menu-show-files').click();
  await expect(page.getByRole('dialog', { name: 'Show the files' }).getByText(words)).toBeVisible({ timeout: 30_000 });
  await shoot(page, viewport, state, '[data-component="modal"]');
  await closeContextQuietly(page.context());
}

test('the menu, the list, the empty folder and the folder that is gone', async ({ browser }) => {
  const { id, folder } = await makeThing(browser, true);
  for (const viewport of VIEWPORTS) {
    const page = await visit(browser, `/conv/${id}`, viewport);
    await openMenu(page);
    await shoot(page, viewport, '01-menu');
    await closeContextQuietly(page.context());
    await shootDialog(browser, id, viewport, '03-empty', 'Nothing is in it yet.');
  }
  mkdirSync(join(folder, 'Pictures'));
  for (const name of ['index.html', 'game.js']) writeFileSync(join(folder, name), name);
  for (const viewport of VIEWPORTS) await shootDialog(browser, id, viewport, '02-files', 'index.html');
  rmSync(folder, { recursive: true });
  for (const viewport of VIEWPORTS) await shootDialog(browser, id, viewport, '04-gone', 'This folder is not there any more.');
});

test('where nobody sits at the computer', async ({ browser }) => {
  const { id, folder } = await makeThing(browser, false);
  writeFileSync(join(folder, 'index.html'), 'x');
  for (const viewport of VIEWPORTS) {
    await shootDialog(browser, id, viewport, '05-another-computer', 'Kept on the computer that Overdeck runs on');
  }
});
