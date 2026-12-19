/**
 * PAN-6709 — the phone's read-only codebase timelapse, proved at 390×844 with
 * touch on an isolated dashboard, never the operator's live one. `npm run
 * build` first: the fixture serves the built frontend from `dist`.
 *
 * Seeding follows pan-5219-mobile-issue-sheet.spec.ts: a `pan-snapshot-cache-v1`
 * localStorage entry seeds the store, and `/ws/rpc` is closed so a real, empty
 * bootstrap can never overwrite it. The timelapse routes are stubbed with a
 * small unpacked schema v1 dataset built here, so the player draws real data.
 *
 * Chromium runs with SwiftShader (the CHROMIUM_ARGS of
 * tests/e2e/fixtures/timelapse-harness.ts) so WebGL2 exists on GPU-less hosts.
 * Touch drags and pinches go through CDP `Input.dispatchTouchEvent`, like
 * tests/e2e/browser/timelapse-gestures.slow.test.ts.
 */

import { mkdirSync } from 'node:fs';

import { test, expect, type Browser, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-6709';
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } as const;

test.use({ launchOptions: { args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] } });
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

const NOW = Date.now();
const DAY = 86_400;
const START = Date.UTC(2026, 9, 1) / 1000;

function iso(offsetMs = 0): string {
  return new Date(NOW + offsetMs).toISOString();
}

/** 60 events over 30 days in src/a, src/b and docs: commits c01–c10 add 30 files, c11–c20 modify them. */
function timelapseData(): unknown {
  const directories = ['src/a', 'src/b', 'docs'];
  const files = Array.from({ length: 30 }, (_, i) => `${directories[i % 3]}/f${i}.${i % 3 === 2 ? 'md' : 'ts'}`);
  const events: Array<{ t: number; path: string; action: 'A' | 'M'; author: string; commit: string }> = [];
  const attributes: Record<string, Record<string, string>> = {};
  for (let c = 0; c < 20; c++) {
    const commit = `c${String(c + 1).padStart(2, '0')}`;
    const t = START + Math.floor((c * 30) / 20) * DAY + c * 60;
    attributes[commit] = { model: c % 2 === 0 ? 'Model A' : 'Model B' };
    for (let k = 0; k < 3; k++) {
      const path = files[(c % 10) * 3 + k];
      events.push({ t, path, action: c < 10 ? 'A' : 'M', author: c % 2 === 0 ? 'Ann' : 'Bob', commit });
    }
  }
  return {
    schemaVersion: 1,
    meta: { title: 'demo', ref: 'main', refDate: START + 30 * DAY, source: 'git' },
    events,
    attributes,
    tracks: [
      {
        id: 'prs',
        label: 'Merged PRs',
        kind: 'markers',
        points: [{ t: START + 12 * DAY, label: 'PAN-12: x (#3)', href: '/issues/PAN-12' }],
      },
    ],
  };
}

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1,
    timestamp: iso(),
    specialists: [],
    backendPanes: [],
    agents: [],
    issues: [
      {
        id: 'PAN-90010',
        identifier: 'PAN-90010',
        title: 'Ship the phone timelapse',
        description: 'A short description.',
        labels: [],
        priority: 2,
        source: 'github',
        status: 'open',
        url: 'https://github.com/eltmon/overdeck/issues/90010',
        createdAt: iso(-120_000),
        updatedAt: iso(-60_000),
      },
    ],
    derivedIssueStates: [{ issueId: 'PAN-90010', state: 'working' }],
  } as unknown as DashboardSnapshot;
}

async function installFixtures(page: Page): Promise<void> {
  const cacheEntry = { data: buildSnapshot(), timestamp: iso() };
  await page.addInitScript((entry) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
  }, cacheEntry);

  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());

  const data = timelapseData();
  await page.route('**/api/registered-projects', (route) => route.fulfill({
    json: [{ key: 'demo', name: 'demo', path: '/p/demo', linearTeam: 'PAN' }],
  }));
  await page.route('**/api/projects/demo/timelapse', (route) => route.fulfill({
    json: { status: 'ready', headSha: 'h1', forkT: null, data },
  }));
  await page.route('**/api/issues/PAN-90010/workspace', (route) => route.fulfill({
    json: { workspace: { id: 'w-1', name: 'feature-pan-90010', isGitRepository: true } },
  }));
  await page.route('**/api/workspace-registry/w-1/timelapse', (route) => route.fulfill({
    json: { status: 'ready', headSha: 'h2', forkT: START + 10 * DAY, data },
  }));
  await page.route('**/api/issues/PAN-90010/costs', (route) => route.fulfill({ status: 403, body: '' }));
  await page.route('**/api/issues/PAN-90010/check-runs', (route) => route.fulfill({
    json: { issueId: 'PAN-90010', pr: null, checkRuns: [], summary: { total: 0, passed: 0, failed: 0, running: 0, skipped: 0, pending: 0, cancelled: 0 } },
  }));
  await page.route('**/api/agent-directory*', (route) => route.fulfill({
    json: { generatedAt: iso(), windowHours: 0, scope: 'live', entries: [] },
  }));
}

async function phoneContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ ...PHONE });
  // PAN-5208: keep the once-per-session logo sting out of this spec's taps and screenshots.
  await context.addInitScript(() => {
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
  return context;
}

type TouchPoint = { x: number; y: number; id: number };

function touch(cdp: CDPSession, type: 'touchStart' | 'touchMove' | 'touchEnd', points: TouchPoint[]): Promise<unknown> {
  return cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : points });
}

async function cameraScale(page: Page): Promise<number> {
  return Number(await page.locator('.tl-player').getAttribute('data-camera-scale'));
}

async function expectTapTarget(page: Page, selector: string): Promise<void> {
  const targets = page.locator(selector);
  const count = await targets.count();
  expect(count, `${selector} renders`).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const target = targets.nth(i);
    if (!(await target.isVisible())) continue;
    const box = await target.boundingBox();
    const label = (await target.getAttribute('aria-label')) || (await target.textContent())?.trim() || `#${i}`;
    expect(box, `${label} has a box`).not.toBeNull();
    expect(box!.width, `${label} width`).toBeGreaterThanOrEqual(44);
    expect(box!.height, `${label} height`).toBeGreaterThanOrEqual(44);
  }
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  mkdirSync(SHOT_DIR, { recursive: true });
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test('a project timelapse plays, scrubs, pinch-zooms and recolors by touch at 390 px', async ({ browser }) => {
  const context = await phoneContext(browser);
  try {
    const page = await context.newPage();
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/m/pipeline`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-component="mobile-app"]')).toBeVisible({ timeout: 30_000 });

    // 1. Pipeline row → project list → full-screen timelapse.
    await page.getByTestId('mobile-timelapse-entry').tap();
    await expect(page).toHaveURL(/\/m\/timelapse$/);
    await page.getByRole('button', { name: /demo/ }).tap();
    const host = page.getByTestId('mobile-timelapse-host');
    await expect(host.locator('canvas.tl-canvas')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('navigation', { name: 'Phone sections' })).toHaveCount(0);

    // 2. A project target autoplays; taps toggle Pause → Play → Pause, then leave it paused.
    const play = page.locator('button.tl-play');
    await expect(play).toHaveAttribute('aria-label', 'Pause');
    await play.tap();
    await expect(play).toHaveAttribute('aria-label', 'Play');
    await play.tap();
    await expect(play).toHaveAttribute('aria-label', 'Pause');
    await play.tap();
    await expect(play).toHaveAttribute('aria-label', 'Play');

    // 3. Paused, a one-finger drag along the slider raises its value: playback cannot move it.
    const range = page.locator('input.tl-range');
    await range.focus();
    await page.keyboard.press('Home');
    const before = Number(await range.inputValue());
    const box = (await range.boundingBox())!;
    const cdp = await context.newCDPSession(page);
    const y = box.y + box.height / 2;
    await touch(cdp, 'touchStart', [{ x: box.x + box.width * 0.1, y, id: 1 }]);
    for (let f = 0.15; f <= 0.9; f += 0.05) await touch(cdp, 'touchMove', [{ x: box.x + box.width * f, y, id: 1 }]);
    await touch(cdp, 'touchEnd', []);
    await expect.poll(async () => Number(await range.inputValue())).toBeGreaterThan(before);
    await expect(play).toHaveAttribute('aria-label', 'Play');

    // 4. A two-finger pinch on the canvas zooms past 1.5× the scale before it.
    const canvas = (await host.locator('canvas.tl-canvas').boundingBox())!;
    const cx = 195;
    const cy = canvas.y + canvas.height / 2;
    const scale = await cameraScale(page);
    const pinch = (type: 'touchStart' | 'touchMove' | 'touchEnd', spread: number) =>
      touch(cdp, type, [{ x: cx - spread, y: cy, id: 1 }, { x: cx + spread, y: cy, id: 2 }]);
    await pinch('touchStart', 30);
    for (let spread = 40; spread <= 120; spread += 10) await pinch('touchMove', spread);
    await pinch('touchEnd', 0);
    await expect.poll(() => cameraScale(page)).toBeGreaterThan(scale * 1.5);

    // 5. Color by Model shows the model legend.
    await page.getByRole('combobox', { name: 'Color by' }).selectOption('model');
    const legend = page.locator('.tl-legend');
    await expect(legend).toContainText('Model A');
    await expect(legend).toContainText('Model B');

    // 6. Tap targets and width.
    await expectTapTarget(page, '[data-component="mobile-timelapse"] > div:first-child button');
    await expectTapTarget(page, '.tl-controls button');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: `${SHOT_DIR}/project-390.png` });
  } finally {
    await context.close();
  }
});

test('the issue sheet opens its workspace timelapse and Back returns to the sheet', async ({ browser }) => {
  const context = await phoneContext(browser);
  try {
    const page = await context.newPage();
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/m/pipeline?issue=PAN-90010`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-component="mobile-app"]')).toBeVisible({ timeout: 30_000 });

    await page.getByRole('button', { name: 'Workspace' }).tap();
    await expect(page).toHaveURL(/\/m\/timelapse\?workspace=w-1&issue=PAN-90010$/);
    await expect(page.getByTestId('mobile-timelapse-host').locator('canvas.tl-canvas')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'Workspace · PAN-90010' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: `${SHOT_DIR}/workspace-390.png` });

    await page.getByRole('button', { name: 'Back' }).tap();
    await expect(page).toHaveURL(/\/m\/pipeline\?issue=PAN-90010$/);
  } finally {
    await context.close();
  }
});

test('a direct /m/timelapse deep link loads the shell and the timelapse', async ({ browser }) => {
  const context = await phoneContext(browser);
  try {
    const page = await context.newPage();
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/m/timelapse?project=demo`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('mobile-timelapse-host').locator('canvas.tl-canvas')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'demo' })).toBeVisible();
    await page.getByRole('button', { name: 'Back' }).tap();
    await expect(page).toHaveURL(/\/m\/timelapse$/);
    await expect(page.getByRole('navigation', { name: 'Phone sections' })).toBeVisible();
  } finally {
    await context.close();
  }
});
