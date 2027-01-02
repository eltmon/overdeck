/**
 * PAN-8318: every thing a person makes has its own folder, end to end.
 *
 * Each journey has an isolated dashboard on a new home, with a space and an umlaut in its path, and the
 * stand-in programs of `fixtures/stand-in-accounts.ts`: Claude Code answers, and the file manager only
 * writes down what it was asked to open. No real account, program or window takes part.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { badTexts } from './fixtures/bad-texts.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { endConversations, makeStandInAccounts, type StandInAccounts } from './fixtures/stand-in-accounts.js';
import { firstAnswer } from './fixtures/stand-in-things.js';
import { givePicture } from './fixtures/give-picture.js';

const WISH = 'A small game with a spaceship';
const SECOND = 'A web page about my garden';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

test.setTimeout(240_000);

let root: string;
let accounts: StandInAccounts;
let dashboard: IsolatedDashboard | undefined;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-8318 Jörg '));
  accounts = makeStandInAccounts(root);
  accounts.signIn('claude');
  dashboard = await startIsolatedDashboard({ simpleView: true, env: accounts.env });
});
test.afterEach(async () => {
  if (dashboard) await endConversations(dashboard);
  await dashboard?.stop();
  dashboard = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const inHome = (...parts: string[]) => join(accounts.env.HOME, ...parts);
/** What a person sees in the home folder: the programs keep their own files under names with a dot. */
const seen = () => readdirSync(accounts.env.HOME).filter((name) => !name.startsWith('.')).sort();

async function open(browser: Browser, path = '/', viewport = DESKTOP): Promise<Page> {
  const page = await (await browser.newContext({ viewport })).newPage();
  await page.goto(`${dashboard!.baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
  return page;
}

/** Sends `text` from Home and waits for the answer in its conversation. Returns what the address names it. */
async function wish(page: Page, text: string): Promise<string> {
  await page.getByTestId('home-composer-input').click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/conv\/[^/?#]+/, { timeout: 120_000 });
  await expect(firstAnswer(page)).toBeVisible({ timeout: 60_000 });
  // The address names the conversation by its number, or for a moment by its name.
  return /\/conv\/([^/?#]+)/.exec(page.url())![1]!;
}

/** `line`: what Home says before the first thing, or after it. */
async function firstScreen(browser: Browser, line = 'You are signed in with Claude.'): Promise<Page> {
  const page = await open(browser);
  await expect(page.getByText(line)).toBeVisible({ timeout: 60_000 });
  return page;
}

async function showTheFiles(page: Page) {
  await page.getByRole('button', { name: /^More conversation actions/ }).click({ timeout: 60_000 });
  await page.getByTestId('conversation-menu-show-files').click();
  const dialog = page.getByRole('dialog', { name: 'Show the files' });
  await expect(dialog.getByText(`Overdeck › ${SECOND}`)).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByText('Pictures', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Kept on this computer')).toBeVisible();
  expect(await badTexts(page, '[data-component="modal"]')).toEqual([]);
  return dialog;
}

test('two messages make two folders, and "Show the files" shows and opens the right one', async ({ browser }) => {
  const first = await firstScreen(browser);
  expect(seen()).toEqual([]);
  await wish(first, WISH);

  const second = await firstScreen(browser, 'Welcome back.');
  await givePicture(second.getByTestId('home-composer-input'), 'photo.png');
  await expect(second.getByText('Uploaded')).toBeVisible({ timeout: 30_000 });
  const id = await wish(second, SECOND);

  expect(seen()).toEqual(['Overdeck']);
  expect(readdirSync(inHome('Overdeck')).sort()).toEqual([WISH, SECOND].sort());
  expect(readdirSync(inHome('Overdeck', SECOND, 'Pictures'))).toEqual(['Picture 1.png']);
  expect(accounts.messages('claude')).toHaveLength(2);
  const folder = inHome('Overdeck', SECOND);

  // The menu is in the full conversation (PAN-8319).
  await second.getByRole('button', { name: 'Show everything' }).click();
  await showTheFiles(second);
  await expect.poll(accounts.opened).toEqual([folder]);

  // A narrow window of this computer opens it too.
  const narrow = await open(browser, `/conv/${id}`, PHONE);
  await showTheFiles(narrow);
  await expect.poll(accounts.opened).toEqual([folder, folder]);

  // The phone page shows the list and opens nothing.
  const phone = await open(browser, `/m?conversation=${id}`, PHONE);
  const dialog = await showTheFiles(phone);
  await expect(dialog.getByRole('button', { name: 'Open the folder' })).toHaveCount(0);
  await phone.waitForLoadState('networkidle').catch(() => undefined);
  expect(accounts.opened()).toEqual([folder, folder]);
});

test('after "Show everything" a message starts in the home folder, and no folder is made', async ({ browser }) => {
  const page = await firstScreen(browser);
  await page.getByRole('button', { name: 'Show everything' }).click();
  await expect(page.getByTestId('topbar')).toBeVisible({ timeout: 30_000 });
  await wish(page, WISH);

  const conversations = await (await fetch(`${dashboard!.baseUrl}/api/conversations`)).json() as { cwd: string }[];
  expect(conversations.map(({ cwd }) => cwd)).toEqual([accounts.env.HOME]);
  expect(existsSync(inHome('Overdeck'))).toBe(false);
});
