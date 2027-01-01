// playwright-ci: exclude takes pictures for the operator; pan-8316-which-account.spec.ts has the checks
/**
 * PAN-8316: the question about the account and the screens up to the moment a message goes out, in pictures,
 * beside the mockup of docs/design/pan-8158. `npm run build` first. The pictures go to
 * docs/design/pan-8158/step-2/<width>-<state>.png.
 *
 * What the message waits for, the checks and the install jobs are faked, so each state stands still. The last
 * picture is a real conversation. Text that is cut or that lies over other text fails the run.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { ConversationStartWait, StartAccount, WaitingStart } from '@overdeck/contracts';
import { badTexts } from './fixtures/bad-texts.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { makeStandInAccounts } from './fixtures/stand-in-accounts.js';

const FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-8158/step-2');
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const AT = { trigger: 'boot', startedAt: '2026-12-31T10:00:00.000Z' };
const WISH = 'A small game with a spaceship';
const QUESTION = 'Which account do you have?';
const PARTS = 'Overdeck is still getting its parts';

const needs = (action: ConversationStartWait['action']): ConversationStartWait => ({ state: 'needs-you', line: '', action });
const ACCOUNT = needs({ kind: 'account' });
const WORKING: ConversationStartWait = { state: 'working', line: '', action: null };
const TOOL = needs({ kind: 'tool', id: 'claude' });
const FAILED: ConversationStartWait = { state: 'failed', line: '', action: { kind: 'retry' } };

test.setTimeout(240_000);

let root: string;
let dashboard: IsolatedDashboard | null = null;

test.beforeEach(() => {
  mkdirSync(FOLDER, { recursive: true });
  root = mkdtempSync(join(tmpdir(), 'pan-8316-pictures-'));
});
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = null;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

for (const viewport of VIEWPORTS) {
  test(`the states at ${viewport.width} px`, async ({ browser }) => {
    dashboard = await startIsolatedDashboard({ simpleView: true, env: makeStandInAccounts(root).env });
    let waiting: WaitingStart | null = null;
    let job: Record<string, unknown> = { state: 'idle' };
    let chosen: StartAccount | null = null;
    let offered: StartAccount[] = ['claude', 'chatgpt', 'google'];
    const page = await (await browser.newContext({ viewport })).newPage();
    // Without it each part of the page reads its own answer, and nothing real is pushed over a faked one.
    await page.route('**/api/page-status*', (route) => route.fulfill({ status: 404, json: {} }));
    await page.route('**/api/waiting-start', (route) => route.fulfill({ json: { waiting } }));
    await page.route('**/api/prereqs/installs', async (route) => {
      const fetched = await fetchForRoute(route, async (response) => await response.json() as { targets: Record<string, { block: null; job: unknown }> });
      if (!fetched) return;
      const { targets, ...rest } = fetched.body;
      for (const part of ['tools', 'herdr', 'tmux']) targets[part] = { block: null, job: { state: 'idle' } };
      targets.claude = { block: null, job };
      await route.fulfill({ json: { ...rest, targets, starting: false } });
    });
    await page.route('**/api/prerequisites*', async (route) => {
      const fetched = await fetchForRoute(route, async (response) => await response.json() as { checks: { found: boolean }[]; backend?: object });
      if (!fetched) return;
      const report = fetched.body;
      for (const check of report.checks) check.found = true;
      await route.fulfill({ json: {
        ...report, backend: { ...report.backend, available: true },
        startAccount: { account: chosen, signedIn: false, asks: chosen === null, offered },
      } });
    });

    const simple = page.locator('[data-component="simple-home"]');
    const shoot = async (state: string, scope = '[data-component="simple-home"]') => {
      await page.evaluate(() => document.fonts.ready);
      expect(await badTexts(page, scope), state).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), state).toBe(viewport.width);
      await page.screenshot({ path: join(FOLDER, `${viewport.width}-${state}.png`), animations: 'disabled', caret: 'hide' });
    };
    const load = async (heading: string) => {
      // The help answer stays after a reload, so leave it first. A name kept in the tab belongs to the picture before.
      await page.evaluate(() => { history.replaceState(null, ''); sessionStorage.clear(); }).catch(() => undefined);
      await page.goto(`${dashboard!.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await expect(simple).toContainText(heading, { timeout: 60_000 });
    };
    const wait = async (heading: string, on: ConversationStartWait, more: Partial<WaitingStart> = {}) => {
      waiting = { name: 'picture', text: WISH, wait: on, account: on === ACCOUNT ? null : 'claude', canChangeAccount: true, ...more };
      await load(heading);
      await expect(simple).toContainText('Your message is saved');
    };
    const press = (name: string) => page.getByRole('button', { name }).click();
    const askForHelp = async () => {
      await load('What would you like to make?');
      await page.getByTestId('home-composer-input').click();
      await page.keyboard.type('Can you help me set you up?');
      await page.keyboard.press('Enter');
      await expect(simple.locator('li').nth(2)).toContainText('Next', { timeout: 30_000 });
    };

    await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await load('You need a Claude, ChatGPT or Google account.');
    await shoot('01-first-screen');

    await wait(QUESTION, ACCOUNT);
    await expect(simple).toContainText('Continue with Google');
    await shoot('02-which-account');
    await press('I have none of these');
    await expect(simple).toContainText('You need one of these accounts');
    await shoot('03-no-account');
    offered = ['claude'];
    await wait('Do you have a Claude account?', ACCOUNT);
    await shoot('04-only-one-account');
    offered = ['claude', 'chatgpt', 'google'];

    await wait('Now sign in to Claude', needs({ kind: 'sign-in', terminal: 'claude', label: '' }));
    await shoot('05-sign-in');

    job = { ...AT, state: 'running', detail: null, missing: null };
    await wait(PARTS, WORKING);
    await shoot('06-getting-parts');
    job = { ...AT, state: 'waiting', reason: 'offline', retryAt: AT.startedAt, missing: null };
    await wait('There is no internet connection right now.', WORKING);
    await shoot('07-getting-parts-no-network');
    job = { state: 'idle' };
    await wait('Overdeck needs your OK to get them.', TOOL);
    await shoot('08-parts-need-your-ok');
    job = { ...AT, state: 'waiting', reason: 'low-data', retryAt: AT.startedAt, missing: null };
    await wait('This connection may cost money', TOOL);
    await shoot('09-parts-connection-costs-money');
    job = { state: 'idle' };

    await wait('One moment.', { state: 'starting', line: '', action: null });
    await shoot('10-one-moment');
    await wait('This did not work', FAILED);
    await shoot('11-did-not-work');
    await wait('it may arrive twice', FAILED, { canChangeAccount: false });
    await shoot('12-may-have-arrived');
    await wait('Overdeck needs one more thing', needs(null));
    await shoot('13-one-more-thing');

    waiting = null;
    await askForHelp();
    await expect(page.getByRole('button', { name: 'Choose your account' })).toBeVisible();
    await shoot('14-help');
    await press('Choose your account');
    await expect(simple).toContainText(QUESTION);
    await shoot('15-help-which-account');
    chosen = 'claude';
    await askForHelp();
    await expect(page.getByRole('button', { name: 'Use another account' })).toBeVisible();
    await shoot('16-help-account-chosen');

    // The same message for somebody who pressed "Show everything".
    chosen = null;
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await load('What would you like to make?');
    await page.getByTestId('home-composer-input').click();
    await page.keyboard.type(WISH);
    await page.keyboard.press('Enter');
    await expect(simple).toContainText(QUESTION, { timeout: 60_000 });
    await press('Show everything');
    await expect(page).toHaveURL(/\/conv\//, { timeout: 30_000 });
    const panel = page.locator('[data-conversation-panel]').first();
    await expect(panel.getByText(QUESTION)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('main .animate-pulse, main [class*="skeleton"]')).toHaveCount(0, { timeout: 30_000 });
    await page.screenshot({ path: join(FOLDER, `${viewport.width}-17-conversation.png`), animations: 'disabled', caret: 'hide' });
    await closeContextQuietly(page.context());
  });
}
