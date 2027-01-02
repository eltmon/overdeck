/**
 * PAN-8332: the top bar gives way in steps, so nothing leaves the window, in a real browser with a
 * mouse and with a touch screen. Runs against its own isolated dashboard; `npm run build` first.
 * To save the pictures of the full bar:
 *   BAR_SCREENSHOT_DIR=<dir> npx playwright test tests/pan-8332-full-bar.spec.ts
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { BackendRestartRecoverySnapshot, NetworkStatus } from '@overdeck/contracts';
import { barFaults } from './fixtures/bar-faults.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openSeededHome } from './fixtures/project-home.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { steadyLayout } from './fixtures/token-rate.js';

const SHOTS = process.env.BAR_SCREENSHOT_DIR;
const WIDTHS = [360, 390, 640, 700, 780, 900, 1024, 1280, 1440] as const;
const WIDTHS_WITH_ROOM = [390, 700, 780, 900, 1024, 1280, 1440] as const;
const POINTERS = [['a mouse', false], ['a touch screen', true]] as const;
const LOST_AT = '2026-12-01T19:04:00.000Z';

/** Fourteen conversations at work: the agents button says "14 agents working". */
const WORKING = Array.from({ length: 14 }, (_, i) => ({
  id: i + 1, name: `bar-${i}`, tmuxSession: `conv-bar-${i}`, title: `Calendar sync rollout ${i}`, status: 'active', isWorking: true,
  cwd: '/tmp/pan-8332', issueId: null, createdAt: '2026-12-24T08:00:00.000Z', endedAt: null, lastAttachedAt: '2026-12-24T08:00:00.000Z',
  sessionAlive: true, isFavorited: false, model: 'claude-opus-5-5', effort: 'high',
}));

const AGENTS: BackendRestartRecoverySnapshot['agents'] = Array.from({ length: 14 }, (_, i) => ({
  id: `agent-pan-${200 + i}`, issueId: `PAN-${200 + i}`, label: `PAN-${200 + i} work agent`, role: 'work', session: `agent-pan-${200 + i}`,
  projectKey: 'overdeck', projectName: 'Overdeck', harness: 'claude-code', model: 'sonnet-5-5', lastActivityAt: LOST_AT,
}));

type Resume = 'offer' | 'running' | null;

function restart(resume: Resume): BackendRestartRecoverySnapshot {
  return {
    lostAt: resume ? LOST_AT : null,
    cause: 'reboot',
    conversations: [],
    agents: resume === 'offer' ? AGENTS : [],
    run: resume === 'running'
      ? {
          state: 'running', conversations: [], agents: AGENTS.map(({ id }) => id), idle: [],
          results: AGENTS.map(({ id }) => ({ id })), waitingForPressure: false,
        } as unknown as BackendRestartRecoverySnapshot['run']
      : null,
    notListed: [],
    pressure: { band: 'ok', availableBytes: 38.4 * 1024 ** 3 },
  };
}

/** The longest words of the network notice: an outage older than a day, and no read since the start. */
function network(notice: boolean): NetworkStatus {
  const now = Date.now();
  const quiet: NetworkStatus = { dataMode: { setting: 'normal', low: false, reason: null }, outages: [], gitHub: null, held: null };
  return notice
    ? {
        ...quiet,
        outages: [{ host: 'api.github.com', since: now - 30 * 60 * 60_000, retryAt: now + 60_000 }],
        gitHub: { lastPulseAt: null, nextPulseAt: now + 60_000, failure: null, repositories: {} },
      }
    : quiet;
}

interface Signs { toApprove: boolean; resume: Resume; notice: boolean }
const EVERY_SIGN: Signs = { toApprove: true, resume: 'offer', notice: true };
const NO_SIGN: Signs = { toApprove: false, resume: null, notice: false };

let dashboard: IsolatedDashboard;
test.setTimeout(180_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

const bar = (page: Page) => page.getByTestId('topbar');
const steps = (page: Page) => bar(page).getAttribute('data-out');

/**
 * A project Home with a long project name, 14 agents, low-cost mode, sound on and the given signs.
 * `signs` is read on every request, so a test can end them. With `clock`, a test can move the page's time.
 */
async function openBar(browser: Browser, signs: Signs, { touch = false, theme = 'light' as 'light' | 'dark', clock = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: touch, locale: 'en-US' });
  const page = await context.newPage();
  if (clock) await page.clock.install();
  // A seen incident: the Resume dialog does not open over the bar.
  await page.addInitScript((id) => localStorage.setItem('overdeck.restartRecovery.seenIncident', id), `reboot:${LOST_AT}`);
  await openSeededHome(page, dashboard.baseUrl, { theme, project: 'quiet', leftColumn: 'open' });

  // Registered after the seed's routes, so they win; the reload asks them.
  let sound = { enabled: true, muted: false, volume: 0.6, speaking: false, mutedIssueCount: 0, daemon: { phase: 'healthy', pid: 4321 } };
  await page.route('**/api/tts/control', (route) => {
    if (route.request().method() === 'PUT') sound = { ...sound, ...(route.request().postDataJSON() as object) };
    return route.fulfill({ json: sound });
  });
  await page.route('**/api/notifications/pause', (route) => route.fulfill({ json: { paused: false, until: null } }));
  await page.route('**/api/conversations', (route) => (route.request().method() === 'GET' ? route.fulfill({ json: WORKING }) : route.fallback()));
  await page.route('**/api/settings', (route) => (route.request().method() === 'GET'
    ? route.fulfill({ json: { background_ai: { cheap_mode: true } } })
    : route.fallback()));
  await page.route('**/api/network/status', (route) => route.fulfill({ json: network(signs.notice) }));
  await page.route('**/api/to-approve', (route) => route.fulfill({ json: {
    entries: signs.toApprove ? Array.from({ length: 12 }, (_, i) => ({ id: `m-${i}`, files: [] })) : [],
    decided: [], othersCanWrite: signs.toApprove, noticeSeen: true,
  } }));
  await page.route(/\/api\/needs-you\/feeds(\?|$)/, (route) => route.fulfill({ json: { revision: 1, feeds: { backendRestart: restart(signs.resume) } } }));
  await page.route('**/api/backend-restart-recovery', (route) => route.fulfill({ json: restart(signs.resume) }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());

  await expect(page.getByTestId('agents-menu-trigger')).toContainText('14 agents working', { timeout: 30_000 });
  await expect(page.getByTestId('low-cost-mode-pill')).toBeAttached();
  await expect(page.getByTestId('topbar-tts')).toHaveAttribute('data-tts-state', 'idle');
  if (signs.toApprove) await expect(page.getByTestId('to-approve-indicator')).toBeVisible({ timeout: 30_000 });
  if (signs.resume) await expect(page.getByTestId('topbar-resume-offer')).toBeVisible({ timeout: 30_000 });
  if (signs.notice) await expect(page.getByTestId('network-status-chip')).toBeAttached({ timeout: 30_000 });
  // The page's own first number comes 5 s after load (PAN-7795). A `resize` before it loses its "23".
  await expect(page.getByTestId('flywheel-needs-you-indicator')).not.toHaveAccessibleName(/Still reading/, { timeout: 15_000 });
  await page.locator('[data-testid="topbar-crumb"] span').first().evaluate((el) => { el.textContent = 'mind-your-now'; });
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a coarse pointer').toBe(touch);
  return { context, page };
}

/** Without the event stream the page never counts to 23, and React can write its own text again. */
async function resize(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.getByTestId('needs-you-count').evaluate((el) => { el.textContent = '23'; });
  await steadyLayout(page);
}

/** Nothing overlaps, every sign shows, and the network state shows once. */
async function expectWholeBar(page: Page, width: number, signs: Signs) {
  const at = `at ${width} px`;
  expect(await barFaults(page), `${at}, after ${await steps(page)}`).toEqual([]);
  const shown = [
    ['flywheel-needs-you-indicator', '23', 'Needs you'],
    ...(signs.toApprove ? [['to-approve-indicator', '12', 'To approve']] : []),
    ...(signs.resume ? [['topbar-resume-offer', signs.resume === 'running' ? '14/14' : '14', signs.resume === 'running' ? 'Resuming' : 'Resume']] : []),
  ] as const;
  for (const [testId, number, words] of shown) {
    const sign = page.getByTestId(testId!);
    await expect(sign, `${testId} ${at}`).toBeVisible();
    await expect(sign, `${testId} ${at}`).toContainText(number!, { useInnerText: true });
    if (width >= 640) await expect(sign, `${testId} ${at}`).toContainText(words!, { useInnerText: true });
  }
  if (signs.notice) {
    const places = [await page.getByTestId('network-status-chip').isVisible(), await page.getByTestId('network-sign').isVisible()];
    expect(places.filter(Boolean), `the network state as text or cloud ${at}`).toHaveLength(1);
  }
}

for (const [pointer, touch] of POINTERS) {
  test(`with every sign, nothing overlaps or leaves the window, with ${pointer}`, async ({ browser }) => {
    const { context, page } = await openBar(browser, EVERY_SIGN, { touch });
    for (const width of WIDTHS) {
      await resize(page, width);
      await expectWholeBar(page, width, EVERY_SIGN);
    }
    await closeContextQuietly(context);
  });

  test(`with To approve alone, nothing overlaps or leaves the window, with ${pointer}`, async ({ browser }) => {
    const signs: Signs = { ...NO_SIGN, toApprove: true };
    const { context, page } = await openBar(browser, signs, { touch });
    for (const width of WIDTHS) {
      await resize(page, width);
      await expectWholeBar(page, width, signs);
    }
    await closeContextQuietly(context);
  });

  test(`with Resume at 14/14, nothing overlaps or leaves a 360 px window, with ${pointer}`, async ({ browser }) => {
    const signs: Signs = { ...EVERY_SIGN, resume: 'running' };
    const { context, page } = await openBar(browser, signs, { touch });
    await expect(page.getByTestId('topbar-resume-offer')).toContainText('14/14');
    await resize(page, 360);
    await expectWholeBar(page, 360, signs);
    await closeContextQuietly(context);
  });

  test(`a bar with room takes no step, with ${pointer}`, async ({ browser }) => {
    const { context, page } = await openBar(browser, NO_SIGN, { touch });
    for (const width of WIDTHS_WITH_ROOM) {
      await resize(page, width);
      expect(await steps(page), `steps at ${width} px`).toBeNull();
      expect(await barFaults(page), `at ${width} px`).toEqual([]);
    }
    await closeContextQuietly(context);
  });
}

/** The bar's own controls that show now; the health menu has copies with the same ids. */
const shownInBar = async (page: Page) => {
  const shown: string[] = [];
  for (const testId of ['topbar-tts', 'topbar-theme', 'topbar-activity-feed']) {
    if (await bar(page).getByTestId(testId).isVisible()) shown.push(testId);
  }
  return shown;
};
const wordmark = (page: Page) => page.getByTestId('topbar-brand').getByText('Overdeck');

for (const [pointer, touch] of POINTERS) {
  test(`the word Overdeck gives way in the first step and the logo stays, with ${pointer}`, async ({ browser }) => {
    const { context, page } = await openBar(browser, EVERY_SIGN, { touch });
    // The word shows from 1024 px in a bar with room, so a full bar must not lose buttons to it there.
    await resize(page, 1023);
    const narrower = { steps: await steps(page), shown: await shownInBar(page) };
    await resize(page, 1024);
    for (const width of [1024, 1280]) {
      await resize(page, width);
      expect(await steps(page), `steps at ${width} px`).toContain('chip-words');
      await expect(wordmark(page), `the word at ${width} px`).toBeHidden();
      await expect(page.getByTestId('topbar-brand').locator('svg'), `the logo at ${width} px`).toBeVisible();
    }
    await resize(page, 1024);
    expect(await steps(page), 'a wider window takes no more steps').toBe(narrower.steps);
    expect(await shownInBar(page), 'a wider window shows no fewer buttons').toEqual(narrower.shown);
    await closeContextQuietly(context);
  });

  test(`a bar with room keeps the word Overdeck, with ${pointer}`, async ({ browser }) => {
    const { context, page } = await openBar(browser, NO_SIGN, { touch });
    for (const width of [1024, 1280]) {
      await resize(page, width);
      expect(await steps(page), `steps at ${width} px`).toBeNull();
      await expect(wordmark(page), `the word at ${width} px`).toBeVisible();
    }
    await closeContextQuietly(context);
  });
}

/** The health menu, and its section for what the bar does not show. */
async function openHealthMenu(page: Page) {
  await page.getByTestId('system-health-pill').click();
  const menu = page.getByRole('dialog', { name: 'System health' });
  await expect(menu).toBeVisible();
  return { menu, more: menu.getByRole('region', { name: 'More from the top bar' }) };
}

test('what left the bar works in the health menu', async ({ browser }) => {
  const { context, page } = await openBar(browser, EVERY_SIGN);
  await resize(page, 640);
  await expect(page.getByTestId('topbar-quiet-controls')).toBeHidden();
  await expect(bar(page).locator('[data-testid="topbar-activity-feed"]')).toBeHidden();
  const { menu, more } = await openHealthMenu(page);
  for (const name of ['Sound', 'Light or dark', 'Activity feed', 'Background AI']) await expect(more.getByText(name, { exact: true })).toBeVisible();
  // A current build renders no notice, so its row does not show.
  await expect(more.getByText('Dashboard build')).toBeHidden();

  const isDark = () => page.evaluate(() => document.documentElement.classList.contains('dark'));
  expect(await isDark()).toBe(false);
  await more.getByTestId('topbar-theme').click();
  expect(await isDark()).toBe(true);

  await more.getByTestId('topbar-tts-mute').click();
  await expect(more.getByTestId('topbar-tts-mute')).toHaveAttribute('aria-pressed', 'true');

  await more.getByTestId('topbar-tts-menu').click();
  await expect(page.getByTestId('topbar-tts-popover')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('topbar-tts-popover')).toBeHidden();
  await expect(menu).toBeVisible();

  await more.getByRole('button', { name: 'Toggle activity feed' }).click();
  await expect(menu).toBeHidden();
  await expect(page.getByTestId('topbar-activity-feed')).toHaveAttribute('aria-pressed', 'true');
  await closeContextQuietly(context);
});

test('on a phone the health menu has the chips that the phone hides', async ({ browser }) => {
  const { context, page } = await openBar(browser, NO_SIGN);
  await resize(page, 390);
  expect(await steps(page)).toBeNull();
  const { menu, more } = await openHealthMenu(page);
  await expect(more.getByText('Background AI', { exact: true })).toBeVisible();
  await expect(more.getByText('Sound', { exact: true })).toHaveCount(0);
  await more.getByRole('button', { name: 'Low-cost mode' }).click();
  await expect(menu).toBeHidden();
  await expect(page).toHaveURL(/\/settings/);
  await closeContextQuietly(context);
});

test('the bar takes its controls back when the signs end', async ({ browser }) => {
  const signs = { ...EVERY_SIGN };
  const { context, page } = await openBar(browser, signs, { clock: true });
  await resize(page, 640);
  await expect(page.getByTestId('topbar-quiet-controls')).toBeHidden();

  // The page asks again by itself: To approve and Resume in seconds, the network in a minute.
  Object.assign(signs, NO_SIGN);
  await page.clock.fastForward('01:00');
  await expect(page.getByTestId('to-approve-indicator')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId('topbar-resume-offer')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId('network-status-chip')).toHaveCount(0, { timeout: 90_000 });

  await expect(page.getByTestId('topbar-theme')).toBeVisible();
  await expect(page.getByTestId('topbar-tts')).toBeVisible();
  await expect(page.getByTestId('topbar-activity-feed')).toBeVisible();
  await expect(page.getByTestId('low-cost-mode-pill')).toBeVisible();
  const { more } = await openHealthMenu(page);
  await expect(more).toHaveCount(0);
  await closeContextQuietly(context);
});

if (SHOTS) {
  test('pictures of the full bar', async ({ browser }) => {
    mkdirSync(SHOTS, { recursive: true });
    for (const theme of ['light', 'dark'] as const) {
      const { context, page } = await openBar(browser, EVERY_SIGN, { theme });
      for (const width of [640, 780]) {
        await resize(page, width);
        await bar(page).screenshot({ path: path.join(SHOTS, `full-bar-${width}-${theme}.png`) });
      }
      // Where sound, light or dark and the activity feed went: the bar and the open health menu.
      await resize(page, 640);
      const { more } = await openHealthMenu(page);
      for (const name of ['Sound', 'Light or dark', 'Activity feed']) await expect(more.getByText(name, { exact: true })).toBeVisible();
      const box = (await more.boundingBox())!;
      await page.screenshot({ path: path.join(SHOTS, `health-menu-640-${theme}.png`), clip: { x: 0, y: 0, width: 640, height: Math.ceil(box.y + box.height) + 12 } });
      await closeContextQuietly(context);
    }
  });
}
