// playwright-ci: exclude takes pictures for the operator; pan-8315-first-screen.spec.ts has the checks
/**
 * PAN-8315: the first screen of a running dashboard in pictures, beside the mockup of docs/design/pan-8158.
 * `npm run build` first. The pictures go to docs/design/pan-8158/step-1/<width>-<state>.png.
 *
 * Only the checks and the install jobs are faked, because this machine has every part. Text that is cut
 * or that lies over other text fails the run.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

const FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-8158/step-1');
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const AT = { trigger: 'boot', startedAt: '2026-12-31T10:00:00.000Z' };
const MISSING = { names: ['git', 'tmux'], bytes: 90_000_000 };
const HELP = 'Can you help me set you up?';

test.setTimeout(240_000);

let root: string;
let dashboard: IsolatedDashboard | null = null;

test.beforeEach(() => {
  mkdirSync(FOLDER, { recursive: true });
  root = mkdtempSync(join(tmpdir(), 'pan-8315-pictures-'));
  mkdirSync(join(root, '.local/bin'), { recursive: true });
  writeFileSync(join(root, '.local/bin/claude'), `#!${process.execPath}
const [first] = process.argv.slice(2);
if (first === '--version' || first === '-v') console.log('2.1.358 (Claude Code)');
else if (first === 'auth') { console.log('{"loggedIn":false}'); process.exitCode = 1; }
`, { mode: 0o755 });
});
test.afterEach(async () => {
  await dashboard?.stop();
  dashboard = null;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Texts that are cut at their own box, or whose lines lie over the lines of another text. */
const badTexts = (page: Page, scope: string): Promise<string[]> => page.evaluate((selector) => {
  const found: { text: string; rects: DOMRect[] }[] = [];
  const bad: string[] = [];
  const top = document.querySelector(selector)!;
  const walk = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const text = node.textContent?.trim();
    const parent = node.parentElement;
    if (!text || !parent?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    if (parent.scrollWidth > parent.clientWidth + 1 && getComputedStyle(parent).overflowX !== 'visible') bad.push(`cut: ${text}`);
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()];
    if (rects.some((rect) => rect.right > innerWidth || rect.left < 0)) bad.push(`outside: ${text}`);
    for (const other of found) {
      if (rects.some((a) => other.rects.some((b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 4 && b.top < a.bottom - 4))) bad.push(`over: ${text} / ${other.text}`);
    }
    found.push({ text, rects });
  }
  return bad;
}, scope);

for (const viewport of VIEWPORTS) {
  test(`the states at ${viewport.width} px`, async ({ browser }) => {
    dashboard = await startIsolatedDashboard({ simpleView: true, env: { HOME: root, PATH: `${join(root, '.local/bin')}:${process.env.PATH}` } });
    let tools: Record<string, unknown> = { state: 'idle' };
    let signedIn = false;
    let complete = true;
    const page = await (await browser.newContext({ viewport })).newPage();
    await page.route('**/api/prereqs/installs', async (route) => {
      const fetched = await fetchForRoute(route, async (response) => await response.json() as { targets: Record<string, { block: null; job: unknown }> });
      if (!fetched) return;
      const answer = fetched.body;
      for (const part of ['herdr', 'tmux']) answer.targets[part] = { block: null, job: { state: 'idle' } };
      answer.targets.tools = { block: null, job: tools };
      await route.fulfill({ json: { ...answer, starting: false } });
    });
    await page.route('**/api/prerequisites*', async (route) => {
      const fetched = await fetchForRoute(route, async (response) => await response.json() as { checks: { required: boolean; found: boolean }[]; backend?: object; codingAgents: { agents: { prerequisiteId: string; signIn: string; signInCommands: string[]; ready: boolean }[] } });
      if (!fetched) return;
      const report = fetched.body;
      for (const check of report.checks) check.found = complete || !check.required;
      const claude = report.codingAgents.agents.find(({ prerequisiteId }) => prerequisiteId === 'claude')!;
      if (signedIn) Object.assign(claude, { signIn: 'ok', signInCommands: [], ready: true });
      await route.fulfill({ json: { ...report, backend: { ...report.backend, available: true } } });
    });

    const simple = page.locator('[data-component="simple-home"]');
    const shoot = async (state: string, scope = '[data-component="simple-home"]') => {
      await page.evaluate(() => document.fonts.ready);
      expect(await badTexts(page, scope), state).toEqual([]);
      await page.screenshot({ path: join(FOLDER, `${viewport.width}-${state}.png`), animations: 'disabled', caret: 'hide' });
    };
    const load = async () => {
      // The help answer stays after a reload, so leave it first.
      await page.evaluate(() => history.replaceState(null, ''));
      await page.goto(`${dashboard!.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('home-composer-input')).toBeVisible({ timeout: 60_000 });
    };
    const askForHelp = async (parts: string) => {
      await load();
      await page.getByTestId('home-composer-input').click();
      await page.keyboard.type(HELP);
      await page.keyboard.press('Enter');
      await expect(simple.locator('li').nth(1)).toContainText(parts, { timeout: 30_000 });
    };

    await load();
    await expect(simple).toContainText('You need a Claude account.');
    await shoot('01-first-screen');
    await askForHelp('Done');
    await expect(simple.locator('li').nth(2)).toContainText('Next');
    await shoot('03-help');
    tools = { ...AT, state: 'running', detail: null, missing: MISSING };
    await askForHelp('On the way');
    await shoot('04-help-parts-on-the-way');
    tools = { ...AT, state: 'waiting', reason: 'offline', retryAt: AT.startedAt, missing: MISSING };
    await askForHelp('Waits for the network');
    await shoot('05-help-no-network');
    tools = { ...AT, state: 'failed', finishedAt: AT.startedAt, message: 'exit 1' };
    await askForHelp('Did not work');
    await expect(simple).toContainText('One part of Overdeck did not arrive. It is not your fault.');
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(1);
    await shoot('06-help-failed');

    tools = { ...AT, state: 'waiting', reason: 'low-data', retryAt: AT.startedAt, missing: MISSING };
    await askForHelp('Waits, because this connection may cost money');
    await shoot('11-help-connection-costs-money');
    tools = { state: 'idle' };
    complete = false;
    await askForHelp('Something is missing');
    await expect(page.getByRole('button', { name: 'Show what is missing' })).toBeVisible();
    await shoot('12-help-something-missing');

    complete = true;
    signedIn = true;
    await askForHelp('Done');
    await expect(simple.locator('li').nth(2)).toContainText('Done');
    await shoot('07-help-signed-in');
    await load();
    await expect(simple).toContainText('You are signed in with Claude.');
    await shoot('02-first-screen-signed-in');

    await page.getByRole('button', { name: 'Show everything' }).click();
    await expect(page.getByTestId('topbar')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'How can I help you?' })).toBeVisible();
    await expect(page.getByTestId('home-simple-view')).toBeVisible();
    // The outline of what loads is gone, and nothing moves any more.
    await expect(page.locator('main .animate-pulse, main [class*="skeleton"]')).toHaveCount(0, { timeout: 30_000 });
    await page.screenshot({ path: join(FOLDER, `${viewport.width}-09-everything.png`), animations: 'disabled', caret: 'hide' });
    if (viewport.width < 900) await page.getByTestId('topbar-open-navigation').click();
    await page.getByTestId('left-menu-help').click();
    await expect(page.getByTestId('left-menu-simple-view')).toBeVisible();
    await shoot('10-way-back', '[role="menu"]');
    await page.getByTestId('left-menu-simple-view').click();
    await expect(simple).toBeVisible({ timeout: 30_000 });

    await page.getByTestId('home-composer-input').click();
    await page.keyboard.type('A small game with a spaceship');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await dashboard.stop();
    dashboard = null;
    await expect(simple).toContainText('Overdeck does not answer.', { timeout: 60_000 });
    await shoot('08-lost-connection');
    await closeContextQuietly(page.context());
  });
}
