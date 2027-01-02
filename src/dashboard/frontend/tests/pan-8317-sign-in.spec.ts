/**
 * PAN-8317: signing in happens in the browser, without a terminal window, end to end.
 *
 * Each journey has an isolated dashboard on a new home and the stand-in programs of
 * `fixtures/stand-in-accounts.ts`, which note the page that the real program would open and wait for the word
 * of the test. So no page of a provider opens and no real account takes part. Every journey fails on a window
 * that it did not ask for, and on a sign-in that still runs when it is over.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { answerAllParts } from './fixtures/all-parts.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { CODE_PAGE, endConversations, makeStandInAccounts, prepareHomeForCodex, STAND_INS, type StandIn, type StandInAccounts } from './fixtures/stand-in-accounts.js';
import { firstAnswer } from './fixtures/stand-in-things.js';

const WISH = 'A small game with a spaceship';
const FINISH = 'Finish signing in in your browser';
const FAILED = 'This did not work, and it is not your fault';
const OFFLINE = 'There is no internet connection right now. When it is back, open the page again.';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const ACCOUNTS = [['Claude', 'claude', DESKTOP], ['ChatGPT', 'codex', PHONE], ['Google', 'agy', DESKTOP]] as const;

test.setTimeout(240_000);
// Each journey has its own home, programs and dashboard.
test.describe.configure({ mode: 'parallel' });

let root: string;
let accounts: StandInAccounts;
let dashboard: IsolatedDashboard | undefined;
/** The windows that Overdeck opened. */
let windows: Page[];
let wantedWindows: number;
let context: BrowserContext | undefined;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-8317-'));
  windows = [];
  wantedWindows = 0;
});
test.afterEach(async () => {
  expect.soft(windows.map((window) => window.url())).toHaveLength(wantedWindows);
  // A page that asks a dashboard which has stopped fails the next test.
  if (context) await closeContextQuietly(context);
  context = undefined;
  if (dashboard) {
    await expect.soft.poll(accounts.runningSignIns, { timeout: 15_000 }).toEqual([]);
    await endConversations(dashboard);
  }
  await dashboard?.stop();
  dashboard = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function start(options: { screen?: boolean } = {}): Promise<void> {
  accounts = makeStandInAccounts(root, undefined, options);
  const home = mkdtempSync(join(tmpdir(), 'overdeck-e2e-home-'));
  prepareHomeForCodex(home);
  dashboard = await startIsolatedDashboard({ home, simpleView: true, env: accounts.env });
}

async function open(browser: Browser, viewport = DESKTOP): Promise<Page> {
  context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.on('popup', (popup) => windows.push(popup));
  await page.goto(`${dashboard!.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  return page;
}

const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true });
const press = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).click();

async function say(page: Page, text: string): Promise<void> {
  await page.getByTestId('home-composer-input').click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

/** A wish and the choice of an account, up to the sign-in. */
async function choose(page: Page, name: string): Promise<void> {
  await say(page, WISH);
  await expect(title(page, 'Which account do you have?')).toBeVisible({ timeout: 60_000 });
  await press(page, new RegExp(`^Continue with ${name}`));
}

async function expectSaved(page: Page): Promise<void> {
  await expect(page.getByText(WISH, { exact: true })).toBeVisible();
  await expect(page.getByText('Your message is saved', { exact: true })).toBeVisible();
  expect(STAND_INS.flatMap(accounts.messages)).toEqual([]);
}

async function expectTheSignIn(page: Page, program: StandIn, name: string, times = 1): Promise<void> {
  await expect(title(page, FINISH)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(`You sign in on ${name}'s own page. Overdeck never sees your password. Your idea is saved.`)).toBeVisible();
  await expect.poll(() => accounts.signIns(program), { timeout: 30_000 }).toEqual(Array.from({ length: times }, () => 'a page'));
  await expect.poll(accounts.runningSignIns, { timeout: 15_000 }).toHaveLength(1);
  await expectSaved(page);
}

/** The message went out by itself: its conversation is open, and only this program has it, once. */
async function expectArrived(page: Page, program: StandIn): Promise<void> {
  await expect(page).toHaveURL(/\/conv\//, { timeout: 120_000 });
  await expect(firstAnswer(page)).toBeVisible({ timeout: 60_000 });
  expect(Object.fromEntries(STAND_INS.map((each) => [each, accounts.messages(each)]))).toEqual({ claude: [], codex: [], agy: [], [program]: [WISH] });
}

for (const [name, program, viewport] of ACCOUNTS) {
  test(`${name}: one page opens, and the message goes out by itself`, async ({ browser }) => {
    await start();
    const page = await open(browser, viewport);
    await choose(page, name);
    await expectTheSignIn(page, program, name);
    accounts.say(program, 'works');
    await expectArrived(page, program);
    expect(accounts.signIns(program)).toEqual(['a page']);
  });

  test(`${name}: no network, a closed page and a refusal each say what to do next, and a second try signs in`, async ({ browser }) => {
    await start();
    accounts.setOffline(true);
    const page = await open(browser, viewport);
    await choose(page, name);
    await expectTheSignIn(page, program, name);
    await expect(page.getByText(OFFLINE, { exact: true })).toBeVisible({ timeout: 15_000 });
    accounts.setOffline(false);
    await expect(page.getByText(OFFLINE, { exact: true })).toHaveCount(0, { timeout: 20_000 });

    await expect(page.getByText('Did you close the page, or use the wrong account? Open the page again.')).toBeVisible();
    await press(page, 'Open the page again');
    await expect(page.getByText('The page is open again.')).toBeVisible({ timeout: 15_000 });
    await expectTheSignIn(page, program, name, 2);

    accounts.say(program, 'refused');
    await expect(title(page, FAILED)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Your idea is saved. Open the page again, and use the account that you want for Overdeck.')).toBeVisible();
    await expect(page.getByText(/denied|code received/)).toHaveCount(0);
    await expectSaved(page);
    await press(page, 'Open the page again');
    await expectTheSignIn(page, program, name, 3);
    accounts.say(program, 'works');
    await expectArrived(page, program);
  });

  test(`${name}: a question opens the terminal that runs already, and the answer there signs in`, async ({ browser }) => {
    await start();
    wantedWindows = 1;
    const page = await open(browser);
    await choose(page, name);
    await expectTheSignIn(page, program, name);
    accounts.say(program, 'asks');
    await expect(title(page, `${name} needs an answer from you`)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Answer in the window that opens. Your idea is saved.')).toBeVisible();
    const [before] = accounts.runningSignIns();

    const opened = page.waitForEvent('popup');
    await press(page, 'Open the window');
    const window = await opened;
    let shown = '';
    window.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => { shown += payload.toString(); }));
    await expect.poll(() => shown, { timeout: 30_000 }).toContain('Which of your two plans do you want to use?');
    expect(accounts.runningSignIns()).toEqual([before]);
    await window.locator('.xterm').click();
    await window.keyboard.type('2');
    await window.keyboard.press('Enter');
    await expectArrived(page, program);
    expect(accounts.answers(program)).toEqual(['2']);
    expect(accounts.signIns(program)).toEqual(['a page']);
  });
}

test('another account ends the first sign-in, and a reload opens no second page', async ({ browser }) => {
  await start();
  const page = await open(browser);
  await choose(page, 'Google');
  await expectTheSignIn(page, 'agy', 'Google');
  await press(page, 'Use another account');
  await expect(title(page, 'Which account do you have?')).toBeVisible({ timeout: 30_000 });
  await expect.poll(accounts.runningSignIns, { timeout: 15_000 }).toEqual([]);

  await press(page, /^Continue with Claude/);
  await expectTheSignIn(page, 'claude', 'Claude');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expectTheSignIn(page, 'claude', 'Claude');
  // A second tab shows the same sign-in.
  const second = await page.context().newPage();
  await second.goto(`${dashboard!.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await expectTheSignIn(second, 'claude', 'Claude');
  await second.close();
  accounts.say('claude', 'works');
  await expectArrived(page, 'claude');
  expect(accounts.signIns('agy')).toEqual(['a page']);
});

test('help signs in without a message, and then the steps show again', async ({ browser }) => {
  await start();
  const page = await open(browser);
  await answerAllParts(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await say(page, 'Can you help me set you up?');
  await press(page, 'Choose your account');
  await press(page, /^Continue with Google/);
  await expect(title(page, FINISH)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("You sign in on Google's own page. Overdeck never sees your password. After that, you say what you want to make.")).toBeVisible();
  await expect.poll(() => accounts.signIns('agy')).toEqual(['a page']);
  accounts.say('agy', 'works');
  await expect(title(page, 'Yes. I am already doing it.')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('listitem').filter({ hasText: 'Sign in to your account' })).toContainText('Done');
  await press(page, 'Say what you want to make');
  await expect(page.getByText('You are signed in with Google.')).toBeVisible();
});

test('a waiting conversation shows the sign-in that Home began, and can begin one itself', async ({ browser }) => {
  await start();
  const page = await open(browser);
  await choose(page, 'Claude');
  await expectTheSignIn(page, 'claude', 'Claude');
  await press(page, 'Show everything');
  await expect(page).toHaveURL(/\/conv\//, { timeout: 30_000 });
  const notice = page.getByTestId('start-wait-notice');
  await expect(notice).toContainText('Finish signing in in your browser.', { timeout: 30_000 });
  expect(accounts.signIns('claude')).toEqual(['a page']);
  accounts.say('claude', 'refused');
  await expect(notice).toContainText('The sign-in did not work.', { timeout: 15_000 });
  await notice.getByRole('button', { name: 'Open the page again' }).click();
  await expect.poll(() => accounts.signIns('claude')).toHaveLength(2);
  await expect(notice).toContainText('Finish signing in in your browser.');
  accounts.say('claude', 'works');
  await expectArrived(page, 'claude');
});

test('without a screen ChatGPT gives a link and a code', async ({ browser }) => {
  await start({ screen: false });
  const page = await open(browser, PHONE);
  await choose(page, 'ChatGPT');
  await expect(page.getByText('Open this page and type in this code:')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('link', { name: CODE_PAGE.address })).toHaveAttribute('href', CODE_PAGE.address);
  await expect(page.getByText(CODE_PAGE.code, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Get a new code' })).toBeVisible();
  await expectSaved(page);
  expect(accounts.signIns('codex')).toEqual(['no page']);
  accounts.say('codex', 'works');
  await expectArrived(page, 'codex');
});
