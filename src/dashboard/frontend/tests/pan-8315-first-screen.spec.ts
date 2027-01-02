/**
 * PAN-8315: the first screen of a new Overdeck, end to end. It asks one thing and shows nothing else.
 *
 * Each journey has an isolated dashboard whose fixture leaves the view to the server (`simpleView`), and
 * a fake home folder with stand-in programs in which nobody is signed in, so a message waits for the
 * account (PAN-8316).
 * The whole visible text and the names of all controls are compared with a list: a new part fails here.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import type { HomeViewState } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { keepFailureRecord, makeStandInAccounts, type StandInAccounts } from './fixtures/stand-in-accounts.js';

const SHOT_DIR = 'test-results/pan-8315';
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const TEXT = [
  'Show everything', 'What would you like to make?', 'Say it in your own words', 'Send',
  'A small game', 'A web page', 'I need help', 'You need a Claude, ChatGPT or Google account. We ask for it next.',
];
const CONTROLS = [
  'button: Show everything', 'textbox: What would you like to make?', 'button: Send',
  'button: A small game', 'button: A web page', 'button: I need help',
];
const QUESTION = [
  'Which account do you have?', 'Continue with', 'Claude', 'Needs a paid plan', 'Continue with', 'ChatGPT', 'The account you use for ChatGPT',
  'Continue with', 'Google', 'May also work without paying. 18 or older, not in every country', 'I have none of these',
];

test.setTimeout(240_000);

let root: string;
let accounts: StandInAccounts;
const running = new Set<IsolatedDashboard>();

test.beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-8315-'));
  accounts = makeStandInAccounts(root);
});

test.afterEach(async () => {
  for (const dashboard of running) {
    await keepFailureRecord(dashboard);
    await dashboard.stop();
  }
  running.clear();
});

test.afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

async function start(opts: { home?: string; port?: number } = {}): Promise<IsolatedDashboard> {
  const dashboard = await startIsolatedDashboard({ ...opts, simpleView: true, env: accounts.env });
  running.add(dashboard);
  return dashboard;
}

async function open(browser: Browser, dashboard: IsolatedDashboard, viewport = DESKTOP): Promise<Page> {
  const page = await (await browser.newContext({ viewport })).newPage();
  await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  return page;
}

const stateOf = async ({ baseUrl }: IsolatedDashboard): Promise<HomeViewState> =>
  await (await fetch(`${baseUrl}/api/home-view`)).json() as HomeViewState;

/** All text that a person can see, line by line, wherever it stands in the page. */
const visibleText = (page: Page): Promise<string[]> => page.evaluate(() => {
  const lines: string[] = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const text = node.textContent?.trim();
    const parent = node.parentElement;
    if (text && parent && !['SCRIPT', 'STYLE'].includes(parent.tagName) && parent.checkVisibility({ visibilityProperty: true, opacityProperty: true })) lines.push(text);
  }
  return lines;
});

const CONTROL_ROLES = /^\s*- (button|link|textbox|combobox|checkbox|switch|tab|menuitem|searchbox|radio|slider) ?(?:"([^"]*)")?/;
/** The names of all controls, as a screen reader hears them. */
const controls = async (page: Page): Promise<string[]> => (await page.locator('body').ariaSnapshot())
  .split('\n').flatMap((line) => { const match = CONTROL_ROLES.exec(line); return match ? [`${match[1]}: ${match[2] ?? ''}`] : []; });

async function expectOnlyTheFirstScreen(page: Page): Promise<void> {
  await expect.poll(() => visibleText(page), { timeout: 60_000 }).toEqual(TEXT);
  expect(await controls(page)).toEqual(CONTROLS);
}

const frame = (page: Page) => page.getByTestId('topbar');

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`) });
}

test('it shows one question and nothing else, and no key opens another part', async ({ browser }) => {
  const dashboard = await start();
  for (const [name, viewport] of [['1440', DESKTOP], ['390', PHONE]] as const) {
    const page = await open(browser, dashboard, viewport);
    await expectOnlyTheFirstScreen(page);
    await shoot(page, `first-screen-${name}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    const heights = await page.getByRole('button').evaluateAll((buttons) => buttons.map((button) => Math.round(button.getBoundingClientRect().height)));
    expect(heights).toEqual(heights.map(() => (viewport === PHONE ? 44 : 40)));

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (const key of ['Control+k', 'Control+j']) await page.keyboard.press(key);
    await expectOnlyTheFirstScreen(page);
    // The one-key shortcuts of the app are only text here.
    await page.keyboard.type('/?]gp');
    await expect(page.getByTestId('home-composer-input')).toHaveText('/?]gp');
    expect(await controls(page)).toEqual(CONTROLS);

    await page.getByRole('button', { name: 'A small game' }).click();
    await expect(page.getByTestId('home-composer-input')).toHaveText('A small game with a spaceship');
    await expect(page.getByTestId('home-composer-input')).toBeFocused();
    await expect(page).toHaveURL(`${dashboard.baseUrl}/`);
    await page.context().close();
  }
});

test('the first paint is right before the server has answered anything', async ({ browser }) => {
  const dashboard = await start();
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const seen = window as unknown as { frameSeen?: boolean };
    new MutationObserver(() => { if (document.querySelector('[data-testid="topbar"]')) seen.frameSeen = true; })
      .observe(document, { childList: true, subtree: true });
  });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/api\/(page-status|home-view)(\?|$)/, async (route) => { await held; await route.continue(); });
  await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('html')).toHaveAttribute('data-home-view', 'simple');
  await expectOnlyTheFirstScreen(page);
  release();
  await expect.poll(() => page.evaluate(() => performance.getEntriesByType('resource').some(({ name }) => name.includes('/api/page-status')))).toBe(true);
  await expectOnlyTheFirstScreen(page);
  expect(await page.evaluate(() => (window as unknown as { frameSeen?: boolean }).frameSeen)).toBeUndefined();
  await context.close();
});

test('"Show everything" counts for every page, a reload, a restart and another browser, and there is a way back', async ({ browser }) => {
  let dashboard = await start();
  const first = await open(browser, dashboard);
  const second = await open(browser, dashboard);
  await expectOnlyTheFirstScreen(first);
  await expectOnlyTheFirstScreen(second);

  await first.getByRole('button', { name: 'Show everything' }).click();
  await expect(frame(first)).toBeVisible();
  await expect(first.locator('[data-component="home-page"]')).toBeVisible();
  // Nobody touches the other page.
  await expect(frame(second)).toBeVisible({ timeout: 15_000 });

  const { port, home } = dashboard;
  await dashboard.stop({ keepHome: true });
  running.delete(dashboard);
  dashboard = await start({ port, home });
  expect(await stateOf(dashboard)).toMatchObject({ view: 'everything', choice: { view: 'everything' } });
  await first.reload({ waitUntil: 'domcontentloaded' });
  const third = await open(browser, dashboard);
  for (const page of [first, third]) {
    await expect(frame(page)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('html')).not.toHaveAttribute('data-home-view');
  }

  // The way back stands on Home, until there is a project.
  await third.getByTestId('home-simple-view').click();
  await expectOnlyTheFirstScreen(third);
  await third.getByRole('button', { name: 'Show everything' }).click();
  await expect(third.getByTestId('home-simple-view')).toBeVisible();

  // The other one, from another page.
  await third.goto(`${dashboard.baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
  await third.getByTestId('left-menu-help').click();
  await third.getByRole('menuitem', { name: 'Back to the simple view' }).click();
  await expect(third).toHaveURL(`${dashboard.baseUrl}/`);
  await expectOnlyTheFirstScreen(third);
  await expect(first.locator('[data-component="simple-home"]')).toBeVisible({ timeout: 15_000 });
  expect(await stateOf(dashboard)).toMatchObject({ view: 'simple', choice: { view: 'simple' } });
});

test('a message from here is kept and does not end the simple view; a conversation from elsewhere does', async ({ browser }) => {
  const dashboard = await start();
  const page = await open(browser, dashboard);
  await expectOnlyTheFirstScreen(page);
  await page.getByTestId('home-composer-input').click();
  await page.keyboard.type('A small game with a spaceship');
  await page.keyboard.press('Enter');
  // It stays on this page and asks for the account, also in a page that opens now.
  const asked = ['Show everything', 'A small game with a spaceship', 'Your message is saved', ...QUESTION];
  await expect.poll(() => visibleText(page), { timeout: 60_000 }).toEqual(asked);
  await expect(page).toHaveURL(`${dashboard.baseUrl}/`);
  expect(await stateOf(dashboard)).toEqual({ view: 'simple', choice: null, answered: false, offerSimple: false });

  const home = await open(browser, dashboard);
  await expect.poll(() => visibleText(home), { timeout: 60_000 }).toEqual(asked);
  await expect(frame(home)).toHaveCount(0);
  const status = await page.evaluate(async () => (await fetch('/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'From somewhere else', model: 'claude-opus-5-6', harness: 'claude-code' }),
  })).status);
  expect(status).toBe(201);
  // Without a reload.
  await expect(frame(home)).toBeVisible({ timeout: 30_000 });
  expect(await stateOf(dashboard)).toEqual({ view: 'everything', choice: null, answered: false, offerSimple: false });
});

for (const [name, viewport] of [['1440', DESKTOP], ['390', PHONE]] as const) {
  test(`a call for help gets the four steps, without an AI, and the steps change by themselves (${name})`, async ({ browser }) => {
    const dashboard = await start();
    const page = await open(browser, dashboard, viewport);
    // What this machine has must not decide the test, so the parts are there and then a network is missing.
    let waiting = true;
    await page.route('**/api/prereqs/installs', async (route) => {
      const fetched = await fetchForRoute(route, async (response) => await response.json() as { targets: Record<string, { block: null; job: unknown }> });
      if (!fetched) return;
      const answer = fetched.body;
      for (const part of ['tools', 'herdr', 'tmux']) answer.targets[part] = { block: null, job: { state: 'idle' } };
      if (waiting) answer.targets.tools!.job = { state: 'waiting', trigger: 'boot', startedAt: '', reason: 'offline', retryAt: '', missing: null };
      await route.fulfill({ json: { ...answer, starting: false } });
    });
    await page.route('**/api/prerequisites*', async (route) => {
      const fetched = await fetchForRoute(route, async (response) => await response.json() as { checks: { found: boolean }[]; backend?: object });
      if (!fetched) return;
      const report = fetched.body;
      for (const check of report.checks) check.found = true;
      await route.fulfill({ json: { ...report, backend: { ...report.backend, available: true } } });
    });
    // The choice and the button both ask for the page of the sign-in (PAN-8317), and here it never comes.
    let pages = 0;
    await page.route('**/api/sign-in/claude', async (route) => {
      if (route.request().method() === 'GET') return route.continue();
      pages += 1;
      await route.fulfill({ status: 500, json: { error: 'sh: exit 1' } });
    });
    await expectOnlyTheFirstScreen(page);
    await page.getByTestId('home-composer-input').click();
    await page.keyboard.type('Can you help me set you up?');
    await page.keyboard.press('Enter');

    const answer = (parts: string, account: string, make: string, ...buttons: string[]) => [
      'Can you help me set you up?', 'Yes. I am already doing it.', "You don't have to install anything. This is where we are:",
      'Overdeck is on this computer', 'Done', 'Overdeck has its parts', parts, 'Sign in to your account', account,
      'Say what you want to make', make, ...buttons,
    ];
    const chooseNext = answer('Done', 'Next', 'After that', 'Choose your account', 'Go back');
    const accountNext = answer('Done', 'Next', 'After that', 'Sign in to Claude', 'Use another account', 'Go back');
    await expect.poll(() => visibleText(page)).toEqual(answer('Waits for the network', 'After that', 'You can do this now', 'Say what you want to make'));
    waiting = false;
    await expect.poll(() => visibleText(page), { timeout: 15_000 }).toEqual(chooseNext);
    expect(await controls(page)).toEqual(['button: Choose your account', 'button: Go back']);
    await page.getByRole('button', { name: 'Choose your account' }).click();
    await expect.poll(() => visibleText(page)).toEqual([...QUESTION, 'Go back']);
    await page.getByRole('button', { name: 'Go back' }).click();
    await expect.poll(() => visibleText(page)).toEqual(chooseNext);
    await page.getByRole('button', { name: 'Choose your account' }).click();
    await page.getByRole('button', { name: /^Continue with Claude/ }).click();
    await expect.poll(() => visibleText(page), { timeout: 15_000 }).toEqual([...accountNext, 'That did not work. Try again.']);
    expect(pages).toBe(1);
    expect(await controls(page)).toEqual(['button: Sign in to Claude', 'button: Use another account', 'button: Go back']);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    await shoot(page, `help-${name}`);

    await page.getByRole('button', { name: 'Sign in to Claude' }).click();
    await expect.poll(() => pages).toBe(2);
    await expect.poll(() => visibleText(page)).toEqual([...accountNext, 'That did not work. Try again.']);
    await expect(page).toHaveURL(`${dashboard.baseUrl}/`);
    expect(await page.evaluate(() => localStorage.getItem('conv-draft:home-composer'))).toBeNull();

    // Back in the browser and "Go back" both lead to the first screen, which knows the account now, and Overdeck stays open.
    const firstScreen = [...TEXT.slice(0, -1), 'You need a Claude account. We ask for it next.'];
    await page.goBack();
    await expect.poll(() => visibleText(page)).toEqual(firstScreen);
    await page.goForward();
    await expect.poll(() => visibleText(page)).toEqual(accountNext);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => visibleText(page), { timeout: 30_000 }).toEqual(accountNext);
    await page.getByRole('button', { name: 'Go back' }).click();
    await expect.poll(() => visibleText(page)).toEqual(firstScreen);
    await expect(page).toHaveURL(`${dashboard.baseUrl}/`);
    await closeContextQuietly(page.context());
    expect(await (await fetch(`${dashboard.baseUrl}/api/conversations`)).json()).toEqual([]);
    expect(await stateOf(dashboard)).toEqual({ view: 'simple', choice: null, answered: false, offerSimple: false });
  });
}

test('a server that stops is said in plain words, and the sentence stays in the box', async ({ browser }) => {
  let dashboard = await start();
  const page = await open(browser, dashboard);
  await expectOnlyTheFirstScreen(page);
  await page.getByTestId('home-composer-input').click();
  await page.keyboard.type('A page about bees');
  const { port, home } = dashboard;
  await dashboard.stop({ keepHome: true });
  running.delete(dashboard);

  const line = page.locator('[data-component="simple-trouble"]');
  await expect(line).toContainText('Overdeck does not answer. It tries again by itself.', { timeout: 60_000 });
  await expect(line.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.getByTestId('home-composer-input')).toHaveText('A page about bees');
  await expect(frame(page)).toHaveCount(0);
  await shoot(page, 'no-answer');

  dashboard = await start({ port, home });
  await expect(line).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByTestId('home-composer-input')).toHaveText('A page about bees');
  await expect(frame(page)).toHaveCount(0);
});

test('an Overdeck with a project never shows it by itself', async ({ browser }) => {
  const home = mkdtempSync(join(tmpdir(), 'overdeck-e2e-home-'));
  mkdirSync(join(root, 'shop'), { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), `projects:\n  shop:\n    name: shop\n    path: ${join(root, 'shop')}\n`);
  const dashboard = await start({ home });
  const page = await open(browser, dashboard);
  await expect(frame(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-component="simple-home"]')).toHaveCount(0);
  await expect(page.getByTestId('home-simple-view')).toHaveCount(0);
  await page.getByTestId('left-menu-help').click();
  await expect(page.getByTestId('left-column-shortcuts')).toBeVisible();
  // The way there is for everybody since PAN-8326; nothing else of the first screen shows.
  await expect(page.getByTestId('left-menu-simple-view')).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-home-view');
});
