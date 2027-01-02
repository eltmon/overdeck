/**
 * PAN-8447: signing in to Claude and to Google on a computer without a screen, end to end. The page gives a link and
 * one field for the code, and the sign-in that runs already gets the code.
 *
 * Each journey has an isolated dashboard on a new home and the stand-in programs of `fixtures/stand-in-accounts.ts`, so
 * no page of a provider opens, and every code is made up. Every journey fails on a window that it did not ask for, on a
 * sign-in that still runs when it is over, and on a typed code that anything kept.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { answerAllParts } from './fixtures/all-parts.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { endConversations, makeStandInAccounts, PAGE_CODES, prepareHomeForCodex, STAND_INS, type StandInAccounts } from './fixtures/stand-in-accounts.js';
import { firstAnswer } from './fixtures/stand-in-things.js';

const WISH = 'A small game with a spaceship';
const FINISH = 'Finish signing in in your browser';
const WRONG = 'This code did not work';
const FIELD = 'Type in the code from the page';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
type Program = keyof typeof PAGE_CODES;
const PAGES: Record<Program, { name: string; host: string; address: string }> = {
  claude: { name: 'Claude', host: 'claude.ai', address: 'https://claude.ai/oauth/authorize?code=true' },
  agy: { name: 'Google', host: 'accounts.google.com', address: 'https://accounts.google.com/o/oauth2/auth?state=none' },
};

test.setTimeout(240_000);
// Each journey has its own home, programs and dashboard.
test.describe.configure({ mode: 'parallel' });

let root: string;
let accounts: StandInAccounts;
let dashboard: IsolatedDashboard | undefined;
/** The windows that Overdeck opened. */
let windows: Page[];
let wantedWindows: number;
let typed: string[];
let context: BrowserContext | undefined;

/** The files below the home of Overdeck and the folder of the stand-ins, with the home of the person, that hold a text. */
function filesWith(text: string): string[] {
  return [dashboard!.home, root].flatMap((folder) => readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      try {
        return readFileSync(path).includes(text);
      } catch {
        return false; // It was removed since.
      }
    }));
}

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-8447-'));
  windows = [];
  wantedWindows = 0;
  typed = [];
});
test.afterEach(async () => {
  expect.soft(windows.map((window) => window.url())).toHaveLength(wantedWindows);
  if (dashboard) {
    for (const code of typed) {
      expect.soft(filesWith(code), 'the files that hold a code').toEqual([]);
      expect.soft(dashboard.output().includes(code), 'the server printed a code').toBe(false);
    }
  }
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

async function open(browser: Browser, viewport: { width: number; height: number }): Promise<Page> {
  accounts = makeStandInAccounts(root, undefined, { screen: false });
  const home = mkdtempSync(join(tmpdir(), 'overdeck-e2e-home-'));
  prepareHomeForCodex(home);
  dashboard = await startIsolatedDashboard({ home, simpleView: true, env: accounts.env });
  context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.on('popup', (popup) => windows.push(popup));
  await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  return page;
}

const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true });
const press = (page: Page | Locator, name: string | RegExp) => page.getByRole('button', { name }).click();

async function say(page: Page, text: string): Promise<void> {
  await page.getByTestId('home-composer-input').click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

/** A wish and the choice of an account, up to the link. */
async function choose(page: Page, program: Program): Promise<void> {
  await say(page, WISH);
  await expect(title(page, 'Which account do you have?')).toBeVisible({ timeout: 60_000 });
  await press(page, new RegExp(`^Continue with ${PAGES[program].name}`));
}

/** The link and the field, here or in the line of a conversation. Gives the process id of the sign-in that waits. */
async function expectLinkAndField(where: Page | Locator, program: Program, times = 1): Promise<string> {
  const link = where.getByRole('link', { name: PAGES[program].host, exact: true });
  await expect(link).toHaveAttribute('href', PAGES[program].address, { timeout: 60_000 });
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(where.getByRole('textbox', { name: FIELD })).toBeVisible();
  expect(accounts.signIns(program)).toEqual(Array.from({ length: times }, () => 'no page'));
  const running = accounts.runningSignIns();
  expect(running).toHaveLength(1);
  return running[0]!;
}

async function typeCode(where: Page | Locator, code: string): Promise<void> {
  typed.push(code);
  await where.getByRole('textbox', { name: FIELD }).fill(code);
  await press(where, 'Go on');
}

/** The message went out by itself: its conversation is open, and only this program has it, once. */
async function expectArrived(page: Page, program: Program): Promise<void> {
  await expect(page).toHaveURL(/\/conv\//, { timeout: 120_000 });
  await expect(firstAnswer(page)).toBeVisible({ timeout: 60_000 });
  expect(Object.fromEntries(STAND_INS.map((each) => [each, accounts.messages(each)]))).toEqual({ claude: [], codex: [], agy: [], [program]: [WISH] });
  // The search for a code finds what Overdeck does keep.
  expect(filesWith(WISH)).not.toEqual([]);
}

for (const [program, viewport, wrong] of [
  ['claude', DESKTOP, PAGE_CODES.claude.wrong],
  // Claude Code asks for another code here, and does not end by itself.
  ['claude', PHONE, PAGE_CODES.claude.cut],
  ['agy', DESKTOP, PAGE_CODES.agy.wrong],
  ['agy', PHONE, PAGE_CODES.agy.wrong],
] as const) {
  const { name } = PAGES[program];
  test(`${name} at ${viewport.width} px: a wrong code, a new one, and the message goes out by itself`, async ({ browser }) => {
    const page = await open(browser, viewport);
    await choose(page, program);
    await expect(title(page, FINISH)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Open this page, sign in, and copy the code that it shows:')).toBeVisible({ timeout: 30_000 });
    const first = await expectLinkAndField(page, program);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);

    await typeCode(page, wrong);
    await expect(title(page, WRONG)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Your idea is saved. Get a new code, and type it in here.')).toBeVisible();
    expect(accounts.codeReaders(program)).toEqual([first]);
    await expect.poll(accounts.runningSignIns, { timeout: 15_000 }).toEqual([]);

    await press(page, 'Get a new code');
    await expect(title(page, FINISH)).toBeVisible({ timeout: 15_000 });
    const second = await expectLinkAndField(page, program, 2);
    await expect(page.getByRole('textbox', { name: FIELD })).toHaveValue('');
    await typeCode(page, PAGE_CODES[program].right);
    await expectArrived(page, program);
    expect(accounts.codeReaders(program)).toEqual([first, second]);
    expect(accounts.signIns(program)).toHaveLength(2);
  });
}

test('help signs in to Google with a code, and then the steps show again', async ({ browser }) => {
  const page = await open(browser, DESKTOP);
  await answerAllParts(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await say(page, 'Can you help me set you up?');
  await press(page, 'Choose your account');
  await press(page, /^Continue with Google/);
  await expect(title(page, FINISH)).toBeVisible({ timeout: 60_000 });
  const running = await expectLinkAndField(page, 'agy');
  await typeCode(page, PAGE_CODES.agy.right);
  await expect(title(page, 'Yes. I am already doing it.')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('listitem').filter({ hasText: 'Sign in to your account' })).toContainText('Done');
  expect(accounts.codeReaders('agy')).toEqual([running]);
});

test('a waiting conversation takes the code for the sign-in that Home began', async ({ browser }) => {
  const page = await open(browser, PHONE);
  await choose(page, 'claude');
  const running = await expectLinkAndField(page, 'claude');
  await press(page, 'Show everything');
  await expect(page).toHaveURL(/\/conv\//, { timeout: 30_000 });
  const notice = page.getByTestId('start-wait-notice');
  expect(await expectLinkAndField(notice, 'claude')).toBe(running);
  await typeCode(notice, PAGE_CODES.claude.right);
  await expectArrived(page, 'claude');
  expect(accounts.codeReaders('claude')).toEqual([running]);
});

for (const program of ['claude', 'agy'] as const) {
  test(`${PAGES[program].name}: a question after the code opens the terminal that runs already`, async ({ browser }) => {
    wantedWindows = 1;
    const page = await open(browser, DESKTOP);
    accounts.say(program, 'asks after the code');
    await choose(page, program);
    const running = await expectLinkAndField(page, program);
    await expect(page.getByRole('button', { name: 'Open the window' })).toHaveCount(0);
    await typeCode(page, PAGE_CODES[program].right);
    await expect(title(page, `${PAGES[program].name} needs an answer from you`)).toBeVisible({ timeout: 30_000 });

    const opened = page.waitForEvent('popup');
    await press(page, 'Open the window');
    const window = await opened;
    let shown = '';
    window.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => { shown += payload.toString(); }));
    await expect.poll(() => shown, { timeout: 30_000 }).toContain('Which of your two plans do you want to use?');
    expect(accounts.runningSignIns()).toEqual([running]);
    await window.locator('.xterm').click();
    await window.keyboard.type('2');
    await window.keyboard.press('Enter');
    await expectArrived(page, program);
    expect(accounts.answers(program)).toEqual(['2']);
    expect(accounts.codeReaders(program)).toEqual([running]);
  });
}
