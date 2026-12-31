/**
 * PAN-7408: the notices about the network fit the window. Vitest applies no layout, so this measures
 * boxes on an **isolated** dashboard whose `/api/network/status` is answered here.
 * The page has a fixed clock: the notice differs across midnight (PAN-7475). The other notices and the
 * health of the machine are answered here too, the long notices among them (PAN-7487).
 *
 * `npm run build` first. To save the pictures:
 *   cd src/dashboard/frontend && NOTICE_SCREENSHOT_DIR=<dir> npx playwright test tests/pan-7408-network-notices.spec.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { projectLegacySystemHealthSummary, type NetworkStatus, type SystemHealthSnapshot } from '@overdeck/contracts';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { seedTokenRate, steadyLayout } from './fixtures/token-rate.js';

test.setTimeout(180_000);

const SHOTS = process.env.NOTICE_SCREENSHOT_DIR;
/** Three agents at work, so that the bar is as full as the operator's. */
const WORKING = ['Release notes draft', 'Calendar sync rollout', 'Theme contrast review'].map((title, i) => ({
  id: i + 1, name: `rate-${i}`, tmuxSession: `conv-rate-${i}`, title, status: 'active', isWorking: true, cwd: '/tmp/pan-7408', issueId: null,
  createdAt: '2026-12-24T08:00:00.000Z', endedAt: null, lastAttachedAt: '2026-12-24T08:00:00.000Z', sessionAlive: true, isFavorited: false,
  model: 'claude-opus-5-5', effort: 'high',
}));
const NORMAL: NetworkStatus = { dataMode: { setting: 'normal', low: false, reason: null }, outages: [], gitHub: null, held: null };
const MINUTE = 60_000;
/** What the clock of the page says, where nothing else is wanted. */
const NOON = Date.parse('2026-12-26T12:00:00Z');
/** The longest text there is: offline, and no read since the start. */
const offline = (now = NOON, forMs = 42 * MINUTE): NetworkStatus => ({
  ...NORMAL,
  outages: [{ host: 'api.github.com', since: now - forMs, retryAt: now + MINUTE }],
  gitHub: { lastPulseAt: null, nextPulseAt: now + MINUTE, failure: null, repositories: {} },
});
/** 00:20 and 12:00 at two places, and an outage that is older than a day. */
const TIMES = [
  { name: 'at noon', timezoneId: 'UTC', now: NOON, forMs: 42 * MINUTE, says: 'Offline since 11:18' },
  { name: 'across midnight in UTC', timezoneId: 'UTC', now: Date.parse('2026-12-27T00:20:00Z'), forMs: 42 * MINUTE, says: 'Offline since 23:38' },
  { name: 'across midnight in New York', timezoneId: 'America/New_York', now: Date.parse('2026-12-27T05:20:00Z'), forMs: 42 * MINUTE, says: 'Offline since 23:38' },
  { name: 'after more than a day', timezoneId: 'UTC', now: Date.parse('2026-12-27T00:20:00Z'), forMs: 30 * 60 * MINUTE, says: 'Offline since Dec 25' },
];
const HELD: NetworkStatus = {
  ...NORMAL,
  dataMode: { setting: 'auto', low: true, reason: 'iPhone hotspot' },
  held: { since: 1, reason: 'iPhone hotspot', items: [{ kind: 'agent', id: 'agent-pan-12', label: 'Work agent for PAN-12', issueId: 'PAN-12' }] },
};

const GIB = 1024 ** 3;
/** A healthy machine with nothing to report, whatever this one does. */
function health(now: number): SystemHealthSnapshot {
  const base: Omit<SystemHealthSnapshot, 'summary'> = {
    version: 2,
    state: 'healthy',
    updatedAt: new Date(now).toISOString(),
    nextPollMs: MINUTE,
    host: {
      state: 'healthy',
      platform: 'linux',
      reasons: [],
      metrics: {
        cpuPercent: 12, loadAverage1m: 1, loadPerCore1m: 0.1,
        totalMemoryBytes: 64 * GIB, usedMemoryBytes: 24 * GIB, availableMemoryBytes: 40 * GIB, memoryUsedPercent: 37.5,
        memoryPressureSomeAvg10: 0, memoryPressureFullAvg10: 0, memoryPressureFreePercent: null,
        swapTotalBytes: 8 * GIB, swapUsedBytes: 0, swapUsedPercent: 0, swapActivityBytesPerMinute: 0,
        committedMemoryBytes: 32 * GIB, commitLimitBytes: 64 * GIB, virtualCommitmentPercent: 50,
      },
    },
    admission: { state: 'open', availableMemoryBytes: 40 * GIB, admittedWorkAgentCount: 0, reasons: [] },
    agents: [],
    services: [],
    topConsumers: [],
  };
  return { ...base, summary: projectLegacySystemHealthSummary(base) };
}

/**
 * What the rest of the page asks about this machine. The long notices are there, as on a new machine:
 * the first is wider than a phone window when nothing caps it (PAN-7487).
 */
const MACHINE: Record<string, unknown> = {
  // No newer build to reload for, and no HTTPS address to offer.
  'health': { buildCommit: null, secureUrl: null },
  'sync-status': { banner: true, summary: 'Could not read sync inputs: missing global context layer', details: [], autoSync: null },
  'settings/conversation-search/status': {
    // A key that worked before and expired: the only reason for this strip (PAN-8159).
    enabled: true, available: true, dbPath: '', chunkCount: 10, indexedFileCount: 2, lastIndexedAt: null, apiKeySource: { kind: 'settings' },
    health: { lastErrorAt: '2026-12-26T11:00:00Z', lastErrorReason: 'Your API key has expired.', lastSuccessAt: null, lastEmbedSuccessAt: null, watcher: null },
  },
  'tracker-status': { configured: [{ type: 'linear', name: 'Linear', envVar: 'LINEAR_API_KEY', hasKey: false }] },
  'cliproxy/status': { running: false, needed: true },
  'settings/codex-auth': { status: 'valid' },
  'linear-mcp-auth': { status: 'none', authUrl: null, authUrlAgentId: null, authUrlExpiresAt: null, declaredAt: null, blockedAgents: [] },
  'prerequisites': { platform: 'linux', checks: [] },
  'claude-code/status': { found: false, outdated: false, version: null, requirements: [], upgrade: null },
};

let dashboard: IsolatedDashboard;
let userHome: string;
test.beforeAll(async () => {
  userHome = mkdtempSync(path.join(tmpdir(), 'pan-7408-home-'));
  dashboard = await startIsolatedDashboard({ env: { HOME: userHome } });
  seedTokenRate(dashboard.home);
});
test.afterAll(async () => {
  await dashboard?.stop();
  // The stopped server's children may still write there for a moment.
  rmSync(userHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function open(browser: Browser, width: number, status: NetworkStatus, { url = '/', now = NOON, timezoneId = 'UTC', answers = {} as Record<string, unknown> } = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: 844 }, locale: 'en-US', timezoneId });
  // The time stands still; timers go on.
  await context.clock.setFixedTime(now);
  await context.addInitScript(() => localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false'));
  await context.route('**/api/network/status', (route) => route.fulfill({ json: status }));
  await context.route('**/api/system/health', (route) => route.fulfill({ json: health(now) }));
  for (const [name, json] of Object.entries({ ...MACHINE, ...answers })) await context.route(`**/api/${name}`, (route) => route.fulfill({ json }));
  await context.route('**/api/conversations', (route) => (route.request().method() === 'GET' ? route.fulfill({ json: WORKING }) : route.fallback()));
  const page = await context.newPage();
  await pollStatusRoutes(page);
  await page.goto(`${dashboard.baseUrl}${url}`, { waitUntil: 'domcontentloaded' });
  return page;
}

/** How far the page scrolls sideways, and the controls of the notice row that reach past the window. */
function widthOfNotices(page: Page): Promise<{ sideways: number; outside: string[] }> {
  return page.evaluate(() => {
    const column = document.querySelector('[data-testid="topbar"]')!.parentElement!;
    return {
      sideways: column.scrollWidth - column.clientWidth,
      outside: [...document.querySelectorAll('[data-component="system-notices-row"] :is(a, button, input)')]
        .filter((el) => el.getClientRects().length > 0 && (el.getBoundingClientRect().left < 0 || el.getBoundingClientRect().right > window.innerWidth))
        .map((el) => el.textContent || el.getAttribute('placeholder') || el.tagName),
    };
  });
}
const FITS = { sideways: 0, outside: [] };

/** The health menu, opened after the scroll that a browser does to bring the dot into view. */
async function openHealthMenu(page: Page) {
  const pill = page.getByTestId('system-health-pill');
  await pill.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
  await pill.click();
  return page.getByRole('dialog', { name: 'System health' });
}

async function shoot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

for (const { name, timezoneId, now, forMs, says } of TIMES) test(`every button of the top bar stays in the window beside the longest notice, ${name}`, async ({ browser }) => {
  const page = await open(browser, 1600, offline(now, forMs), { now, timezoneId });
  const chip = page.getByTestId('network-status-chip');
  await expect(chip).toHaveText(`${says} · GitHub data from before the start`, { timeout: 30_000 });
  await expect(page.getByTestId('low-cost-mode-pill')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('agents-menu-trigger')).toHaveAttribute('aria-label', /^3 agents working/, { timeout: 30_000 });
  for (const width of [1600, 1440, 1366, 1280, 1152, 1024, 900, 768, 640]) {
    await page.setViewportSize({ width, height: 844 });
    await steadyLayout(page);
    const seen = await page.evaluate(() => {
      const chipBox = document.querySelector<HTMLElement>('[data-testid="network-status-chip"]')!;
      const text = chipBox.firstChild!;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, text.textContent!.indexOf(' ·'));
      return {
        outside: [...document.querySelectorAll('[data-testid="topbar"] button')]
          .filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().right > window.innerWidth)
          .map((el) => el.getAttribute('aria-label') ?? el.getAttribute('title')),
        shortened: chipBox.scrollWidth > chipBox.clientWidth,
        shown: chipBox.getClientRects().length > 0,
        signShown: document.querySelector('[data-testid="network-sign"] svg')!.getClientRects().length > 0,
        sinceShows: range.getBoundingClientRect().right <= chipBox.getBoundingClientRect().right,
      };
    });
    await shoot(page, `offline-${name.replaceAll(' ', '-')}-${width}`);
    expect(seen.outside, `outside the window at ${width} px`).toEqual([]);
    // One of the two says it, never both and never none.
    expect([seen.shown, seen.signShown], `chip and sign at ${width} px`).toEqual([width >= 900, width < 900]);
    if (width >= 900) expect(seen.sinceShows, `"Offline since" and the time at ${width} px`).toBe(true);
    if (width >= 1440) expect(seen.shortened, `shortened at ${width} px`).toBe(false);
  }
  await page.context().close();
});

test('a phone shows it at the health dot and says it in the health menu', async ({ browser }) => {
  const page = await open(browser, 390, offline());
  const pill = page.getByTestId('system-health-pill');
  await expect(pill.getByTestId('network-sign').locator('svg')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('system-health-dot')).toBeVisible();
  await expect(page.getByTestId('network-status-chip')).toBeHidden();
  await shoot(page, 'phone-sign');
  // The notices above the bar fit the window. A wider one leaves a column that nobody can swipe, but that
  // still scrolls when a button is brought into view, and then everything is shifted (PAN-7487).
  await expect(page.getByTestId('sync-required-banner')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('conversation-search-banner')).toBeVisible({ timeout: 30_000 });
  await steadyLayout(page);
  expect(await widthOfNotices(page)).toEqual(FITS);
  // What a browser does for a control it brings into view, and Playwright when it tries a click again.
  const dialog = await openHealthMenu(page);
  await expect(dialog.getByRole('status', { name: 'healthy system health' })).toBeVisible({ timeout: 30_000 });
  const section = dialog.getByRole('region', { name: 'Network' });
  await expect(section).toContainText('GitHub has not answered since');
  await expect(section).toContainText('can be out of date');
  // Without scrolling: the menu is longer than the window.
  await expect(section).toBeInViewport({ ratio: 1 });
  await shoot(page, 'phone-menu');
  await page.context().close();

  const normal = await open(browser, 390, NORMAL);
  await expect(normal.getByTestId('system-health-dot')).toBeVisible({ timeout: 30_000 });
  await expect(normal.getByTestId('network-sign')).toHaveCount(0);
  await normal.context().close();
});

/** Nothing else in the row or below it, so that one notice and the health menu fit a phone's height. */
const QUIET = {
  'sync-status': { banner: false },
  'settings/conversation-search/status': { enabled: false },
  'tracker-status': { configured: [] },
  'cliproxy/status': { running: true },
};
/** The other notices of the row that a route feeds. The width cap limits a notice, not what stands in it. */
const ALONE = [
  {
    name: 'the Linear sign-in',
    says: 'Linear authentication required',
    answers: {
      'linear-mcp-auth': {
        status: 'active', authUrl: null, authUrlAgentId: null, authUrlExpiresAt: null, declaredAt: '2026-12-26T11:00:00Z',
        blockedAgents: [{ agentId: 'agent-pan-12', issueId: 'PAN-12', declaredAt: '2026-12-26T11:00:00Z', expiresAt: '2026-12-26T13:00:00Z', notifiedAt: null }],
      },
    },
  },
  { name: 'the Codex sign-in', says: 'Codex authentication expired', answers: { 'settings/codex-auth': { status: 'expired', source: 'native' } } },
  {
    name: 'the Claude Code upgrade',
    says: 'is older than',
    answers: {
      'claude-code/status': {
        found: true, outdated: true, version: '2.1.0',
        requirements: [{ modelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', minVersion: '2.2.0', satisfied: false }],
        upgrade: { runnable: false, display: 'sudo npm install -g @anthropic-ai/claude-code@latest' },
      },
    },
  },
  {
    name: 'the setup checklist',
    says: 'Finish setting up Overdeck',
    // Home has a card of its own instead.
    url: '/settings',
    answers: {
      'prerequisites': {
        platform: 'linux', allRequiredFound: false,
        checks: [{ id: 'tmux', name: 'tmux', required: true, purpose: 'Runs agents', found: false, version: null, install: { linux: 'sudo apt-get install -y tmux', mac: 'brew install tmux', win: '' } }],
      },
    },
  },
];

for (const { name, says, url, answers } of ALONE) test(`on a phone, ${name} notice does not widen the page`, async ({ browser }) => {
  const page = await open(browser, 390, offline(), { url, answers: { ...QUIET, ...answers } });
  const row = page.locator('[data-component="system-notices-row"]');
  await expect(row).toContainText(says, { timeout: 30_000 });
  // Away from the machine of the server, what is folded in a notice starts open.
  await row.evaluate((el) => el.querySelectorAll('details').forEach((details) => { details.open = true; }));
  await steadyLayout(page);
  await shoot(page, `phone-${name.replaceAll(' ', '-')}`);
  expect(await widthOfNotices(page)).toEqual(FITS);
  const dialog = await openHealthMenu(page);
  await expect(dialog.getByRole('region', { name: 'Network' })).toBeInViewport({ ratio: 1 });
  await page.context().close();
});

test('/m says it in one line below its header', async ({ browser }) => {
  const page = await open(browser, 390, offline(), { url: '/m' });
  const line = page.getByTestId('network-line');
  await expect(line).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Nothing needs you.')).toBeVisible({ timeout: 30_000 });
  const button = line.getByRole('button');
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await shoot(page, 'm-line');
  await button.click();
  await expect(line).toContainText('Overdeck asks again by itself.');
  await shoot(page, 'm-line-open');
  await page.context().close();
});

test('on a phone the start notice has a row of its own', async ({ browser }) => {
  const page = await open(browser, 390, HELD);
  const banner = page.getByTestId('held-start-banner');
  await expect(banner).toBeVisible({ timeout: 30_000 });
  // A second notice, whatever this machine has set up.
  await banner.evaluate((el) => el.insertAdjacentHTML('afterend', '<div class="flex min-w-0 flex-1 px-4 py-1"><p class="truncate text-xs">Another notice of this row</p></div>'));
  await steadyLayout(page);
  const boxes = await banner.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el.querySelector('p')!);
    return { width: el.getBoundingClientRect().width, textRight: range.getBoundingClientRect().right, buttonLeft: el.querySelector('button')!.getBoundingClientRect().left };
  });
  await shoot(page, 'phone-held');
  expect(boxes.width).toBe(390);
  expect(boxes.textRight).toBeLessThanOrEqual(boxes.buttonLeft);
  await page.context().close();
});
