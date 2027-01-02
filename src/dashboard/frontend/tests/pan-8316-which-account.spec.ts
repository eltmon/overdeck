/**
 * PAN-8316: from the wish on the first screen to the account that it goes to, end to end.
 *
 * Each journey has an isolated dashboard on a new home and the stand-in programs of
 * `fixtures/stand-in-accounts.ts`, so no real account takes part. What counts is the log of each
 * program: the message is in the one that was chosen, once, and in no other.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { parse } from 'yaml';
import { contrast } from './fixtures/contrast.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { endConversations, makeStandInAccounts, prepareHomeForCodex, STAND_INS, type StandIn, type StandInAccounts } from './fixtures/stand-in-accounts.js';
import { firstAnswer } from './fixtures/stand-in-things.js';

const WISH = 'A small game with a spaceship';
const QUESTION = 'Which account do you have?';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

test.setTimeout(240_000);

let root: string;
let accounts: StandInAccounts;
let dashboard: IsolatedDashboard | undefined;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-8316-'));
  windows = [];
});
test.afterEach(async () => {
  expect.soft(windows).toEqual([]);
  if (dashboard) await endConversations(dashboard);
  await dashboard?.stop();
  dashboard = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function start(leaveOut?: 'claude'): Promise<IsolatedDashboard> {
  accounts = makeStandInAccounts(root, leaveOut);
  const home = mkdtempSync(join(tmpdir(), 'overdeck-e2e-home-'));
  prepareHomeForCodex(home);
  dashboard = await startIsolatedDashboard({ home, simpleView: true, env: accounts.env });
  return dashboard;
}

/** Pages on which the question was there, at any moment and after any change of the address. */
const asked = new WeakMap<Page, boolean>();

/** No journey here needs a window. */
let windows: string[] = [];

async function open(browser: Browser, viewport = DESKTOP): Promise<Page> {
  const page = await (await browser.newContext({ viewport })).newPage();
  page.on('popup', (popup) => windows.push(popup.url()));
  page.on('console', (message) => { if (message.text() === 'the question shows') asked.set(page, true); });
  await page.addInitScript((question) => {
    new MutationObserver(() => {
      if (document.querySelector('h1')?.textContent === question) console.log('the question shows');
    }).observe(document, { childList: true, subtree: true, characterData: true });
  }, QUESTION);
  await page.goto(`${dashboard!.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  return page;
}

async function wish(page: Page, text = WISH): Promise<void> {
  await page.getByTestId('home-composer-input').click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true });
const press = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).click();

async function expectTheQuestion(page: Page): Promise<void> {
  await expect(title(page, QUESTION)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(WISH, { exact: true })).toBeVisible();
  await expect(page.getByText('Your message is saved', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(`${dashboard!.baseUrl}/`);
}

/** The sign-in opens its page after the choice, without a click and without a window of Overdeck (PAN-8317). */
async function expectTheSignIn(page: Page, program: StandIn): Promise<void> {
  await expect(title(page, 'Finish signing in in your browser')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => accounts.signIns(program), { timeout: 30_000 }).toEqual(['a page']);
  expect(STAND_INS.flatMap(accounts.messages)).toEqual([]);
}

async function signIn(page: Page, program: StandIn): Promise<void> {
  await expectTheSignIn(page, program);
  accounts.say(program, 'works');
}

/** The message went out: its conversation is open, and only this program has it. */
async function expectOnlyIn(page: Page, program: StandIn, messages = [WISH]): Promise<void> {
  await expect(page).toHaveURL(/\/conv\//, { timeout: 120_000 });
  await expect(firstAnswer(page)).toBeVisible({ timeout: 60_000 });
  expect(Object.fromEntries(STAND_INS.map((each) => [each, accounts.messages(each)])))
    .toEqual({ claude: [], codex: [], agy: [], [program]: messages });
  for (const other of STAND_INS) if (other !== program) expect(accounts.starts(other)).toBe(0);
}

const config = (): { models: { default_conversation_model: string }; codex: unknown } =>
  parse(readFileSync(join(dashboard!.home, 'config.yaml'), 'utf8')) as ReturnType<typeof config>;

for (const [name, program, model, viewport] of [
  ['Claude', 'claude', /^claude-/, DESKTOP], ['ChatGPT', 'codex', /^gpt-/, PHONE], ['Google', 'agy', /^gemini-/, DESKTOP],
] as const) {
  test(`a wish goes to ${name} once, and the next one goes there without a question`, async ({ browser }) => {
    await start();
    const page = await open(browser, viewport);
    await expect(page.getByText('You need a Claude, ChatGPT or Google account. We ask for it next.')).toBeVisible({ timeout: 60_000 });
    await wish(page);
    await expectTheQuestion(page);
    expect(STAND_INS.map(accounts.starts)).toEqual([0, 0, 0]);
    await press(page, new RegExp(`^Continue with ${name}`));
    await signIn(page, program);
    await expectOnlyIn(page, program);
    expect(config().models.default_conversation_model).toMatch(model);
    // The choice leaves the rest of the file alone.
    expect(config().codex).toEqual({ transport: 'tui' });
    expect(readFileSync(join(dashboard!.home, 'config.yaml'), 'utf8')).toContain('# a program in a terminal');

    const next = await open(browser, viewport);
    await expect(next.getByText(`You are signed in with ${name}.`)).toBeVisible({ timeout: 60_000 });
    await wish(next, 'A web page about my garden');
    await expectOnlyIn(next, program, [WISH, 'A web page about my garden']);
    expect(asked.get(next)).toBeUndefined();
  });
}

test('the question survives a reload and a restart, and "I have none of these" leads to Google', async ({ browser }) => {
  await start();
  const page = await open(browser, PHONE);
  await wish(page);
  await expectTheQuestion(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expectTheQuestion(page);

  // A dashboard of a test takes up no waiting message when it starts (`isPeerDashboardProcess`), so the restart
  // comes at a question that only a person ends. `kept-start-driver.test.ts` has the other one.
  await press(page, /^Continue with Claude/);
  await expectTheSignIn(page, 'claude');
  await press(page, 'Use another account');
  await expectTheQuestion(page);
  const { port, home } = dashboard!;
  await dashboard!.stop({ keepHome: true });
  dashboard = await startIsolatedDashboard({ home, port, simpleView: true, env: accounts.env });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expectTheQuestion(page);
  expect(STAND_INS.map(accounts.starts)).toEqual([0, 0, 0]);

  await press(page, 'I have none of these');
  await expect(title(page, 'You need one of these accounts')).toBeVisible();
  await press(page, 'Go back');
  await expectTheQuestion(page);
  await press(page, 'I have none of these');
  await press(page, 'Make a Google account');
  await signIn(page, 'agy');
  await expectOnlyIn(page, 'agy');
});

test('another account at the sign-in takes the message, and the first one never gets it', async ({ browser }) => {
  await start();
  const page = await open(browser);
  await wish(page);
  await expectTheQuestion(page);
  await press(page, /^Continue with Claude/);
  await expectTheSignIn(page, 'claude');
  await press(page, 'Use another account');
  await expectTheQuestion(page);
  // The sign-in of the first account ends, so its page leads nowhere any more.
  await expect.poll(accounts.runningSignIns, { timeout: 15_000 }).toEqual([]);
  await press(page, /^Continue with Google/);
  await signIn(page, 'agy');
  await expectOnlyIn(page, 'agy');
  // A later sign-in to the first account changes nothing.
  accounts.signIn('claude');
  await wish(await open(browser), 'A web page about my garden');
  await expect.poll(() => accounts.messages('agy'), { timeout: 120_000 }).toEqual([WISH, 'A web page about my garden']);
  expect(accounts.messages('claude')).toEqual([]);
});

for (const [name, program, signedIn] of [['ChatGPT', 'codex', ['codex']], ['Claude', 'claude', ['claude', 'codex']]] as const) {
  test(`who is signed in with ${signedIn.join(' and ')} already is asked nothing, and ${name} gets the message`, async ({ browser }) => {
    await start();
    for (const each of signedIn) accounts.signIn(each);
    const page = await open(browser);
    await expect(page.getByText(`You are signed in with ${name}.`)).toBeVisible({ timeout: 60_000 });
    await wish(page);
    await expectOnlyIn(page, program);
    expect(asked.get(page)).toBeUndefined();
  });
}

test('parts that do not come can be tried again, and then the message goes out without a click', async ({ browser }) => {
  await start('claude');
  accounts.signIn('claude');
  const page = await open(browser);
  await wish(page);
  await expectTheQuestion(page);
  await press(page, /^Continue with Claude/);
  // A dashboard of a test gets nothing unasked.
  await press(page, 'Get them now');
  await expect(page.getByText('Overdeck goes on by itself.')).toBeVisible({ timeout: 30_000 });
  accounts.endInstall('fails');
  await expect(title(page, 'This did not work, and it is not your fault')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/npm|E500|stand-in/)).toHaveCount(0);
  await press(page, 'Try again');
  await expect(page.getByText('Overdeck goes on by itself.')).toBeVisible({ timeout: 30_000 });
  expect(accounts.starts('claude')).toBe(0);
  accounts.endInstall('works');
  await expectOnlyIn(page, 'claude');
});

test('"Show everything" opens the conversation, where the same question waits', async ({ browser }) => {
  await start();
  const page = await open(browser);
  await wish(page);
  await expectTheQuestion(page);
  await press(page, 'Show everything');
  await expect(page).toHaveURL(/\/conv\//, { timeout: 30_000 });
  await expect(page.getByTestId('topbar')).toBeVisible();
  const panel = page.locator('[data-conversation-panel]').first();
  await expect(panel.getByText(QUESTION)).toBeVisible({ timeout: 30_000 });
  const kept = panel.getByTitle('Kept on the server');
  await expect(kept).toHaveCSS('opacity', '1'); // `contrast` does not count it.
  for (const dark of [true, false]) {
    await page.evaluate((on) => document.documentElement.classList.toggle('dark', on), dark);
    for (const text of [kept.getByText(WISH), kept.getByText('Waiting to be sent'), kept.getByRole('button', { name: 'Edit' })]) {
      await expect.poll(() => contrast(text), { message: `dark: ${dark}` }).toBeGreaterThanOrEqual(4.5);
    }
  }
  accounts.signIn('codex');
  await panel.getByRole('button', { name: 'ChatGPT' }).click();
  await expectOnlyIn(page, 'codex');
});
