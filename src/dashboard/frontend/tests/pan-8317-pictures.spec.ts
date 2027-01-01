// playwright-ci: exclude takes pictures for the operator; pan-8317-sign-in.spec.ts has the checks
/**
 * PAN-8317: every state of a sign-in without a window, on Home, in the help answer and in a waiting
 * conversation, in pictures. `npm run build` first. The pictures go to
 * docs/design/pan-8158/step-3/<width>-<state>.png, whose README.md puts the mockup beside them.
 *
 * What the message waits for and how far the sign-in is are faked, so each state stands still. The conversation
 * is a real one. Text that is cut or that lies over other text fails the run.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { SignInRun, SignInState, StartAccount, WaitingStart } from '@overdeck/contracts';
import { answerAllParts } from './fixtures/all-parts.js';
import { badTexts } from './fixtures/bad-texts.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { CODE_PAGE, endConversations, makeStandInAccounts, prepareHomeForCodex } from './fixtures/stand-in-accounts.js';

const FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-8158/step-3');
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const WISH = 'A small game with a spaceship';
const TERMINALS: Record<StartAccount, string> = { claude: 'claude', chatgpt: 'codex', google: 'agy' };

const at = (state: SignInRun['state'], more: Partial<SignInRun> = {}, way: SignInState['way'] = 'browser'): SignInState => ({ way, run: { state, offline: false, page: null, codeSent: false, ...more } });
const BEFORE: SignInState = { way: 'browser', run: null };
const CODE = at('open', { page: CODE_PAGE }, 'code');
/** PAN-8447: the person brings a code from the page. */
const PASTE = at('open', { page: { address: 'https://claude.ai/oauth/authorize?code=true', code: null } }, 'paste');
const PASTE_FAILED = at('failed', { codeSent: true }, 'paste');

test.setTimeout(240_000);

let root: string;
let dashboard: IsolatedDashboard | null = null;

test.beforeEach(() => {
  mkdirSync(FOLDER, { recursive: true });
  root = mkdtempSync(join(tmpdir(), 'pan-8317-pictures-'));
});
test.afterEach(async () => {
  if (dashboard) await endConversations(dashboard);
  await dashboard?.stop();
  dashboard = null;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

for (const viewport of VIEWPORTS) {
  test(`the states at ${viewport.width} px`, async ({ browser }) => {
    const home = mkdtempSync(join(tmpdir(), 'overdeck-e2e-home-'));
    prepareHomeForCodex(home);
    dashboard = await startIsolatedDashboard({ home, simpleView: true, env: makeStandInAccounts(root).env });
    let waiting: WaitingStart | null = null;
    let signIn: SignInState = BEFORE;
    const page = await (await browser.newContext({ viewport })).newPage();
    await page.route(/\/api\/(conversations\/[^/]+\/)?sign-in(\/[a-z]+)?$/, (route) => route.fulfill({ json: signIn }));

    const simple = page.locator('[data-component="simple-home"]');
    const shoot = async (state: string, scope: string, top = 0) => {
      await page.evaluate(() => document.fonts.ready);
      expect(await badTexts(page, scope), state).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), state).toBe(viewport.width);
      await page.screenshot({
        path: join(FOLDER, `${viewport.width}-${state}.png`), animations: 'disabled', caret: 'hide',
        ...(top > 0 ? { clip: { x: 0, y: top, width: viewport.width, height: viewport.height - top } } : {}),
      });
    };
    const shootHome = (state: string) => shoot(state, '[data-component="simple-home"]');
    const load = async (text: string) => {
      // The help answer stays after a reload, so leave it first. A name kept in the tab belongs to the picture before.
      await page.evaluate(() => { history.replaceState(null, ''); sessionStorage.clear(); }).catch(() => undefined);
      await page.goto(`${dashboard!.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await expect(simple).toContainText(text, { timeout: 60_000 });
    };
    const wait = async (text: string, state: SignInState, account: StartAccount = 'claude') => {
      signIn = state;
      waiting = {
        name: 'picture', text: WISH, account, canChangeAccount: true,
        wait: { state: 'needs-you', line: '', action: { kind: 'sign-in', terminal: TERMINALS[account], label: '' } },
      };
      await load(text);
      await expect(simple).toContainText('Your message is saved');
    };
    const press = (name: string | RegExp) => page.getByRole('button', { name }).click();
    const say = async (text: string) => {
      await page.getByTestId('home-composer-input').click();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
    };

    // Without it each part of the page reads its own answer, and nothing real is pushed over a faked one.
    await page.route('**/api/page-status*', (route) => route.fulfill({ status: 404, json: {} }));
    await page.route('**/api/waiting-start', (route) => route.fulfill({ json: { waiting } }));
    await answerAllParts(page);
    await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'domcontentloaded' });

    await wait('Now sign in to Claude', BEFORE);
    await shootHome('01-sign-in');
    await wait('Did you close the page', at('open'));
    await shootHome('02-finish-in-browser');
    await press('Open the page again');
    await expect(simple).toContainText('The page is open again.');
    await shootHome('03-opened-again');
    await wait('There is no internet connection right now.', at('open', { offline: true }));
    await shootHome('04-no-network');
    await wait(CODE_PAGE.code, CODE, 'chatgpt');
    await shootHome('05-link-and-code');
    await wait('Claude needs an answer from you', at('asks'));
    await shootHome('06-question');
    await wait('This did not work', at('failed'));
    await shootHome('07-did-not-work');
    await wait('Nothing came back from your browser', at('timed-out'));
    await shootHome('08-nothing-came-back');
    await wait('One moment.', at('ended'));
    await shootHome('09-one-moment');
    await wait('Type in the code from the page', PASTE);
    await shootHome('20-link-and-field');
    await wait('This code did not work', PASTE_FAILED);
    await shootHome('21-code-did-not-work');

    // Help, for somebody who has said nothing yet. The server keeps the chosen account.
    waiting = null;
    signIn = BEFORE;
    await load('What would you like to make?');
    await say('Can you help me set you up?');
    await press('Choose your account');
    signIn = at('open');
    await press(/^Continue with Claude/);
    await expect(simple).toContainText('After that, you say what you want to make.', { timeout: 30_000 });
    await shootHome('10-help-finish-in-browser');
    signIn = at('failed');
    await expect(simple).toContainText('This did not work', { timeout: 10_000 });
    await shootHome('11-help-did-not-work');

    // A real conversation that waits for ChatGPT.
    await page.unroute('**/api/page-status*');
    await page.unroute('**/api/waiting-start');
    signIn = BEFORE;
    await load('What would you like to make?');
    await say(WISH);
    await expect(simple).toContainText('Now sign in to Claude', { timeout: 60_000 });
    await press('Use another account');
    await press(/^Continue with ChatGPT/);
    await expect(simple).toContainText('Now sign in to ChatGPT', { timeout: 60_000 });
    await press('Show everything');
    await expect(page).toHaveURL(/\/conv\//, { timeout: 30_000 });
    const notice = page.getByTestId('start-wait-notice');
    await expect(page.locator('main .animate-pulse, main [class*="skeleton"]')).toHaveCount(0, { timeout: 30_000 });
    for (const [state, name, text] of [
      [BEFORE, '12-conversation', 'Sign in to'],
      [at('open'), '13-conversation-finish-in-browser', 'Finish signing in in your browser.'],
      [at('open', { offline: true }), '14-conversation-no-network', 'There is no internet connection right now.'],
      [CODE, '15-conversation-link-and-code', CODE_PAGE.code],
      [at('asks'), '16-conversation-question', 'It needs an answer from you.'],
      [at('failed'), '17-conversation-did-not-work', 'The sign-in did not work.'],
      [at('timed-out'), '18-conversation-nothing-came-back', 'Nothing came back from your browser.'],
      [at('ended'), '19-conversation-one-moment', 'One moment.'],
      [PASTE, '22-conversation-link-and-field', 'Type in the code from the page'],
      [PASTE_FAILED, '23-conversation-code-did-not-work', 'This code did not work.'],
    ] as const) {
      signIn = state;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(notice).toContainText(text, { timeout: 30_000 });
      await expect(page.locator('main .animate-pulse, main [class*="skeleton"]')).toHaveCount(0, { timeout: 30_000 });
      // The first one shows the whole page, the others the message and what is below it.
      const top = state === BEFORE ? 0 : Math.max(0, Math.round((await notice.boundingBox())!.y) - 140);
      await shoot(name, '[data-testid="start-wait-notice"]', top);
    }
    await closeContextQuietly(page.context());
  });
}
