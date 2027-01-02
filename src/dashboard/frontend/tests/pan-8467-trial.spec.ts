/**
 * PAN-8467: a trial of the first day, end to end, against the real routes. The person's Overdeck has every program and
 * sign-in (stand-ins in a stand-in home, `fixtures/trial-journey.ts`), and the trial starts from zero. At the end every
 * file of the person is the same.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { TrialState } from '@overdeck/contracts';
import { pickPort, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { keepFailureRecord, STAND_INS, type StandInAccounts } from './fixtures/stand-in-accounts.js';
import { GAME_ANSWER } from './fixtures/stand-in-things.js';
import { bringPartsIntoTrial, openTrial, startOwnOverdeck, trialFolderOf, WISH } from './fixtures/trial-journey.js';

test.setTimeout(360_000);

let root: string;
let accounts: StandInAccounts;
let dashboard: IsolatedDashboard | null = null;
let neighbour: ChildProcess | null = null;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-8467-'));
  ({ dashboard, accounts } = await startOwnOverdeck(root));
});

test.afterEach(async () => {
  neighbour?.kill('SIGKILL');
  neighbour = null;
  if (dashboard) {
    await keepFailureRecord(dashboard);
    const trial = trialFolderOf(dashboard);
    await keepFailureRecord({ home: join(trial, 'od'), personHome: join(trial, 'home') }, 'first-hour-trial');
  }
  await dashboard?.stop();
  dashboard = null;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** What the person's own Overdeck writes by itself while it runs. */
const OWN_RECORDS = /^(trial(-deleting-\d+)?|logs|metrics|(overdeck|cache)\.db(-shm|-wal)?)(\/|$)/;

/** Every file of the person with its hash: the home folder, and the folder of the own Overdeck. */
function filesOfThePerson(): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (base: string, folder: string, skip?: RegExp): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (skip?.test(relative(base, path))) continue;
      if (entry.isDirectory()) walk(base, path, skip);
      else if (entry.isSymbolicLink()) found[path] = readlinkSync(path);
      else if (entry.isFile()) found[path] = createHash('sha256').update(readFileSync(path)).digest('hex');
    }
  };
  walk(root, root);
  walk(dashboard!.home, dashboard!.home, OWN_RECORDS);
  return found;
}

/** A program of the person that listens on a port, as their CLIProxy does on 8317. */
async function startNeighbour(): Promise<{ requests: () => Promise<number> }> {
  const port = await pickPort();
  neighbour = spawn(process.execPath, ['-e', `
    let count = 0;
    require('node:http').createServer((request, response) => {
      if (request.url !== '/count') count += 1;
      response.end(String(count));
    }).listen(${port}, '127.0.0.1');
  `], { env: { ...process.env, ...accounts.env, NODE_OPTIONS: '', OVERDECK_HOME: dashboard!.home }, stdio: 'ignore' });
  const requests = async (): Promise<number> => Number(await (await fetch(`http://127.0.0.1:${port}/count`)).text());
  await expect.poll(() => requests().catch(() => -1)).toBe(0);
  return { requests };
}

const question = (page: Page, title: string) => page.getByRole('alertdialog', { name: title });
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name });
const get = async <T>(base: string, path: string): Promise<T> => await (await fetch(`${base}${path}`)).json() as T;

/** The programs for a conversation that an Overdeck finds. */
const installedIn = async (base: string): Promise<string[]> =>
  (await get<{ codingAgents: { agents: { prerequisiteId: string; installed: boolean }[] } }>(base, '/api/prerequisites'))
    .codingAgents.agents.filter(({ installed }) => installed).map(({ prerequisiteId }) => prerequisiteId);

/** The state as the page of the person reads it. */
const stateOf = (page: Page): Promise<TrialState['kind']> =>
  page.evaluate(async () => (await (await fetch('/api/trial')).json() as { kind: TrialState['kind'] }).kind);

async function say(page: Page, text: string): Promise<void> {
  await page.getByTestId('home-composer-input').click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

/** The first screen of a new Overdeck, under the line of the trial. */
async function expectTheFirstScreen(trial: Page): Promise<void> {
  await expect(trial.getByRole('heading', { level: 1, name: 'What would you like to make?' })).toBeVisible({ timeout: 60_000 });
  await expect(trial.getByText('You need a Claude, ChatGPT or Google account. We ask for it next.')).toBeVisible({ timeout: 60_000 });
  await expect(trial.getByTestId('topbar')).toHaveCount(0);
}

test('the whole first day, and nothing of the person changes', async ({ browser }) => {
  const own = dashboard!;
  const folder = trialFolderOf(own);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // From the first paint on, in every page and after every reload.
  await context.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="sync-required-banner"]')) sessionStorage.setItem('bar-seen', 'yes');
    }).observe(document, { childList: true, subtree: true });
  });
  const page = await context.newPage();
  await page.goto(`${own.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  const { requests } = await startNeighbour();
  expect(await stateOf(page)).toBe('none');
  // The own Overdeck makes the folder of agy when it first looks for its sign-in, so that comes before the hashes.
  expect(await installedIn(own.baseUrl)).toEqual(expect.arrayContaining(['claude', 'codex', 'agy']));
  const before = filesOfThePerson();

  let trial = await openTrial(page, 'Try the first day');
  let trialUrl = new URL(trial.url()).origin;
  expect(await stateOf(page)).toBe('running');
  expect(await stateOf(trial)).toBe('inside');
  await expectTheFirstScreen(trial);

  // The computer has every program and sign-in, and the trial has none of them.
  expect(await installedIn(trialUrl)).toEqual([]);
  await say(trial, WISH);
  await expect(trial.getByRole('heading', { level: 1, name: 'Which account do you have?' })).toBeVisible({ timeout: 60_000 });

  const barSeen = () => trial.evaluate(() => sessionStorage.getItem('bar-seen'));
  expect(await barSeen()).toBeNull();

  // The stand-ins take the place of what the trial would load. It picks its terminal program when it starts, so they
  // come while it is kept.
  await button(trial, 'End the trial').click();
  await button(trial, 'Keep it').click();
  await expect(question(trial, 'Your trial has ended')).toHaveCount(0, { timeout: 30_000 });
  await expect(question(page, 'Your trial has ended')).toHaveCount(0, { timeout: 30_000 });
  expect(await stateOf(page)).toBe('left');
  await trial.close();
  const parts = bringPartsIntoTrial(folder);
  trial = await openTrial(page, 'Go on with your trial');
  trialUrl = new URL(trial.url()).origin;
  await expect(trial.getByRole('heading', { level: 1, name: 'Which account do you have?' })).toBeVisible({ timeout: 60_000 });

  // The sign-in of Google is in the keyring, so the trial says what it cannot show, and starts nothing.
  parts.signIn('agy');
  await button(trial, /^Continue with Google/).click();
  await expect(trial.getByText('You are signed in on this computer already. A trial cannot show this step here.')).toBeVisible({ timeout: 30_000 });
  expect(parts.signIns('agy')).toEqual([]);

  // Claude keeps it in a file, and the trial has its own.
  await button(trial, 'Use another account').click();
  await button(trial, /^Continue with Claude/).click();
  await expect.poll(() => parts.signIns('claude'), { timeout: 60_000 }).toHaveLength(1);
  parts.say('claude', 'works');
  await expect(trial).toHaveURL(/\/conv\//, { timeout: 120_000 });
  await expect(trial.getByText('Your game is ready.')).toBeVisible({ timeout: 60_000 });
  await expect(trial.getByTestId('trial-line')).toBeVisible();
  expect(parts.messages('claude')).toEqual([WISH]);

  // The first sync runs by itself, a minute after the start, and no bar ever asked for it.
  await expect.poll(async () => (await get<{ autoSync: { lastRunAt: string | null } }>(trialUrl, '/api/sync-status')).autoSync.lastRunAt, { timeout: 180_000 }).not.toBeNull();
  await expect(trial.getByTestId('sync-required-banner')).toHaveCount(0);
  expect(await barSeen()).toBeNull();

  // A window without the frame has the line too, and its page fits under it.
  const popout = await trial.context().newPage();
  const [made] = await get<{ id: number }[]>(trialUrl, '/api/conversations');
  await popout.goto(`${trialUrl}/popout/conversation/${made!.id}`);
  await expect(popout.getByTestId('trial-line')).toBeVisible({ timeout: 30_000 });
  await expect(popout.getByText(GAME_ANSWER).first()).toBeVisible({ timeout: 30_000 });
  const bottom = await popout.getByTestId('trial-line').evaluate((line) => line.nextElementSibling!.firstElementChild!.getBoundingClientRect().bottom);
  expect(bottom).toBe(popout.viewportSize()!.height);
  await popout.close();

  // The wish has a folder of its own, and the question names what is in it.
  await button(trial, 'End the trial').click();
  await expect(trial).toHaveURL(`${own.baseUrl}/`, { timeout: 60_000 });
  await expect(question(trial, 'Your trial has ended').getByRole('listitem')).toHaveText([WISH, 'index.html'], { timeout: 30_000 });
  // The page that started it asks too.
  await expect(question(page, 'Your trial has ended')).toBeVisible({ timeout: 30_000 });
  expect(await stateOf(page)).toBe('ended');
  await expect(fetch(`${trialUrl}/api/health`)).rejects.toThrow();

  await button(trial, 'Delete the trial').click();
  await expect(question(trial, 'Your trial has ended')).toHaveCount(0, { timeout: 30_000 });
  await expect(question(page, 'Your trial has ended')).toHaveCount(0, { timeout: 30_000 });
  expect(await stateOf(page)).toBe('none');
  expect(readdirSync(own.home).filter((name) => name.startsWith('trial'))).toEqual([]);

  expect(filesOfThePerson()).toEqual(before);
  expect(neighbour!.exitCode).toBeNull();
  expect(await requests()).toBe(0);
  for (const program of STAND_INS) {
    expect([accounts.signIns(program), accounts.starts(program), accounts.messages(program)]).toEqual([[], 0, []]);
  }

  // The page is still signed in, and the next trial is empty again.
  const next = await openTrial(page, 'Try the first day');
  await expectTheFirstScreen(next);
  expect(await get<unknown[]>(new URL(next.url()).origin, '/api/conversations')).toEqual([]);
  await button(next, 'End the trial').click();
  await expect(question(next, 'Your trial has ended')).toContainText('Nothing was made in it.');
});

test('a kept trial goes on where it was, and can be deleted later', async ({ browser }) => {
  const own = dashboard!;
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.goto(`${own.baseUrl}/`, { waitUntil: 'domcontentloaded' });
  const trial = await openTrial(page, 'Try the first day');
  await expectTheFirstScreen(trial);
  await say(trial, WISH);
  await expect(trial.getByRole('heading', { level: 1, name: 'Which account do you have?' })).toBeVisible({ timeout: 60_000 });
  await button(trial, 'End the trial').click();
  await expect(question(trial, 'Your trial has ended')).toBeVisible({ timeout: 60_000 });
  await button(trial, 'Keep it').click();
  await expect(question(trial, 'Your trial has ended')).toHaveCount(0);
  expect(await stateOf(page)).toBe('left');
  await trial.close();

  // The message still waits for an account there.
  const again = await openTrial(page, 'Go on with your trial');
  await expect(again.getByRole('heading', { level: 1, name: 'Which account do you have?' })).toBeVisible({ timeout: 60_000 });
  await expect(again.getByText(WISH, { exact: true })).toBeVisible();
  await button(again, 'End the trial').click();
  await button(again, 'Keep it').click();
  await expect(question(again, 'Your trial has ended')).toHaveCount(0);

  await page.keyboard.press('Control+k');
  await page.keyboard.type('trial');
  await page.getByRole('option', { name: 'Delete the trial' }).click();
  await expect(question(page, 'Delete the trial?').getByRole('listitem')).toHaveText([WISH]);
  await button(page, 'Delete the trial').click();
  await expect(question(page, 'Delete the trial?')).toHaveCount(0, { timeout: 30_000 });
  expect(await stateOf(page)).toBe('none');
  expect(existsSync(trialFolderOf(own))).toBe(false);
});
