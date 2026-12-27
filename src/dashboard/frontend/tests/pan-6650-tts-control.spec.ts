/**
 * PAN-6650: the always-visible top-bar TTS control, in a real browser.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's
 * live dashboard on :3011) and in its own browser contexts, on the pattern of
 * `pan-6011-resume-topbar.spec.ts`. The isolated home has no TTS daemon, so `GET
 * /api/tts/control` is mocked per state and `PUT /api/tts/control` answers with the mocked
 * snapshot merged with the request body (a pass-through would return the isolated home's real
 * `enabled: false` and flip the control to off mid-test). One test runs the real route
 * without mocks. Its daemon calls carry the isolated home's own token, so a daemon running on
 * this machine refuses them.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { isGet, nextLoadResponse } from './fixtures/next-response.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

test.setTimeout(180_000);

// Resolved from the repo root, not cwd: `npx playwright test` runs from `src/dashboard/frontend`.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'screenshots', 'pan-6650');
const screenshotPath = (name: string) => path.join(SCREENSHOT_DIR, `${name}.png`);

type State = 'idle' | 'speaking' | 'muted' | 'paused' | 'unavailable' | 'off';
type Theme = 'light' | 'dark';

interface Snapshot {
  enabled: boolean;
  muted: boolean;
  volume: number;
  speaking: boolean;
  mutedIssueCount: number;
  daemon: { phase: 'stopped' | 'starting' | 'healthy' | 'unhealthy'; pid: number | null; error?: string; model?: string; queueDepth?: number; gpuMemoryUsedMb?: number };
}

const BASE: Snapshot = {
  enabled: true,
  muted: false,
  volume: 0.6,
  speaking: false,
  mutedIssueCount: 0,
  daemon: { phase: 'healthy', pid: 4321, model: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice', queueDepth: 0, gpuMemoryUsedMb: 4096 },
};

const STATES: Record<State, Snapshot> = {
  idle: BASE,
  speaking: { ...BASE, speaking: true },
  muted: { ...BASE, muted: true, mutedIssueCount: 2 },
  paused: BASE,
  unavailable: { ...BASE, daemon: { phase: 'stopped', pid: null, error: 'daemon not running' } },
  off: { ...BASE, enabled: false, daemon: { phase: 'stopped', pid: null } },
};

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

interface ControlMock {
  /** The snapshot GET answers with; PUT merges its body into it. */
  current: Snapshot;
  paused: boolean;
  puts: Array<Record<string, unknown>>;
}

/**
 * Mock the control routes on `page`. With `persist`, a PUT also reaches the real server (so
 * config.yaml gets the new volume) before it is answered from the mock.
 */
async function mockControl(page: Page, initial: Snapshot, options: { paused?: boolean; persist?: boolean } = {}): Promise<ControlMock> {
  const mock: ControlMock = { current: initial, paused: options.paused ?? false, puts: [] };
  await pollStatusRoutes(page);
  await page.route('**/api/tts/control', async (route) => {
    const request = route.request();
    if (request.method() === 'PUT') {
      const body = request.postDataJSON() as Record<string, unknown>;
      mock.puts.push(body);
      if (options.persist && !(await fetchForRoute(route, (response) => response.text()))) return;
      mock.current = { ...mock.current, ...body } as Snapshot;
      return route.fulfill({ json: mock.current });
    }
    return route.fulfill({ json: mock.current });
  });
  await page.route('**/api/notifications/pause', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: mock.paused ? { paused: true, until: null } : { paused: false, until: null } });
  });
  return mock;
}

async function newPage(browser: Browser, viewport: { width: number; height: number }, theme: Theme = 'dark'): Promise<{ context: BrowserContext; page: Page }> {
  const phone = viewport.width < 640;
  const context = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone });
  const page = await context.newPage();
  await page.addInitScript(({ t, closeFeed }) => {
    localStorage.setItem('overdeck.ui.theme', t);
    // The session-feed sidebar opens by default and, at phone width, covers the top bar.
    if (closeFeed) localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, { t: theme, closeFeed: phone });
  return { context, page };
}

async function expectState(page: Page, state: State): Promise<void> {
  const control = page.getByTestId('topbar-tts');
  await expect(control).toBeVisible({ timeout: 30_000 });
  await expect(control).toHaveAttribute('data-tts-state', state);
}

/** Navigates, then waits for the two reads that decide the control's state (PAN-7031). */
async function loadAndExpectState(page: Page, navigate: () => Promise<unknown>, state: State): Promise<void> {
  const reads = ['/api/tts/control', '/api/notifications/pause'].map((path) => nextLoadResponse(page, isGet(path)));
  await navigate();
  await Promise.all(reads);
  await expectState(page, state);
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6650 top-bar TTS control', () => {
  for (const viewport of [DESKTOP, PHONE]) {
    for (const theme of ['light', 'dark'] as const) {
      test(`renders every state at ${viewport.width}px in ${theme}`, async ({ browser }) => {
        const { context, page } = await newPage(browser, viewport, theme);
        const mock = await mockControl(page, STATES.idle);
        await page.goto(`${dashboard.baseUrl}/`);
        for (const state of Object.keys(STATES) as State[]) {
          mock.current = STATES[state];
          mock.paused = state === 'paused';
          await loadAndExpectState(page, () => page.reload(), state);
          await page.getByTestId('topbar').screenshot({
            path: screenshotPath(`${state}-${viewport.width}-${theme}`),
            animations: 'disabled',
          });
        }
        await closeContextQuietly(context);
      });
    }

    test(`opens the popover at ${viewport.width}px`, async ({ browser }) => {
      const { context, page } = await newPage(browser, viewport, 'dark');
      await mockControl(page, STATES.muted);
      await loadAndExpectState(page, () => page.goto(`${dashboard.baseUrl}/`), 'muted');
      await page.getByTestId('topbar-tts-menu').click();
      const dialog = page.getByRole('dialog', { name: 'Text-to-speech' });
      await expect(dialog).toBeVisible();
      await expect(page.getByTestId('topbar-tts-volume')).toBeFocused();
      const box = await dialog.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
      await page.screenshot({
        path: screenshotPath(`popover-${viewport.width}-dark`),
        clip: { x: 0, y: 0, width: viewport.width, height: Math.min(viewport.height, 360) },
        animations: 'disabled',
      });
      await closeContextQuietly(context);
    });
  }

  test('one click mutes, and ArrowRight on the slider raises the volume by 5 %', async ({ browser }) => {
    const { context, page } = await newPage(browser, DESKTOP);
    const mock = await mockControl(page, STATES.idle);
    await loadAndExpectState(page, () => page.goto(`${dashboard.baseUrl}/`), 'idle');

    await page.getByTestId('topbar-tts-mute').click();
    await expect(page.getByTestId('topbar-tts-mute')).toHaveAttribute('aria-pressed', 'true');
    await expectState(page, 'muted');
    // PAN-7016: mute is optimistic (the cache updates in onMutate before the PUT lands), so a
    // one-shot read can run before the route has recorded it.
    await expect.poll(() => mock.puts).toEqual([{ muted: true }]);

    await page.getByTestId('topbar-tts-menu').click();
    const slider = page.getByTestId('topbar-tts-volume');
    await expect(slider).toBeFocused();
    await slider.press('ArrowRight');
    await expect.poll(() => mock.puts.length).toBe(2);
    expect(mock.puts[1]).toEqual({ volume: 0.65 });
    await closeContextQuietly(context);
  });

  test('keeps 44 px touch targets and no overflow at 390 px with a coarse pointer', async ({ browser }) => {
    const { context, page } = await newPage(browser, PHONE);
    await mockControl(page, STATES.idle);
    await loadAndExpectState(page, () => page.goto(`${dashboard.baseUrl}/`), 'idle');

    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    for (const testId of ['topbar-tts-mute', 'topbar-tts-menu']) {
      const box = await page.getByTestId(testId).boundingBox();
      expect(box, testId).not.toBeNull();
      expect(box!.height, testId).toBeGreaterThanOrEqual(44);
    }
    const rightEdges = await page.getByTestId('topbar').evaluate((bar) => (
      Array.from(bar.children).map((child) => ({
        testId: child.getAttribute('data-testid') ?? `${child.tagName}.${child.className}`,
        right: child.getBoundingClientRect().right,
      }))
    ));
    for (const { testId, right } of rightEdges) {
      expect(right, testId).toBeLessThanOrEqual(PHONE.width);
    }
    await closeContextQuietly(context);
  });

  test('a top-bar volume change on Home shows in Settings, and TTS settings opens /settings', async ({ browser }) => {
    const { context, page } = await newPage(browser, DESKTOP);
    const mock = await mockControl(page, STATES.idle, { persist: true });
    await loadAndExpectState(page, () => page.goto(`${dashboard.baseUrl}/`), 'idle');

    await page.getByTestId('topbar-tts-menu').click();
    await page.getByTestId('topbar-tts-volume').fill('45');
    await expect.poll(() => mock.puts).toEqual([{ volume: 0.45 }]);

    await page.getByTestId('topbar-tts-settings').click();
    await expect(page).toHaveURL(/\/settings(\?|#|$)/);
    await expect(page.getByText('45% output volume')).toBeVisible({ timeout: 30_000 });
    await closeContextQuietly(context);
  });

  test('a top-bar volume change updates an open Settings page', async ({ browser }) => {
    const { context, page } = await newPage(browser, DESKTOP);
    const mock = await mockControl(page, STATES.idle);
    await loadAndExpectState(page, () => page.goto(`${dashboard.baseUrl}/settings`), 'idle');
    await expect(page.getByText(/% output volume$/)).toBeVisible({ timeout: 30_000 });

    await page.getByTestId('topbar-tts-menu').click();
    await page.getByTestId('topbar-tts-volume').fill('30');
    await expect.poll(() => mock.puts).toEqual([{ volume: 0.3 }]);

    await expect(page.getByText('30% output volume')).toBeVisible();
    await closeContextQuietly(context);
  });

  test('the real route reports TTS off on a fresh home and keeps a mute across a reload', async ({ browser }) => {
    const { context, page } = await newPage(browser, DESKTOP);
    // A page start takes this answer from the combined route, and this test is about the own one.
    await pollStatusRoutes(page);
    await loadAndExpectState(page, () => page.goto(`${dashboard.baseUrl}/`), 'off');
    await expect(page.getByTestId('topbar-tts-mute')).toHaveCount(0);

    const put = await page.evaluate(async () => {
      const response = await fetch('/api/tts/control', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ muted: true }),
      });
      return { status: response.status, body: await response.json() as { muted?: boolean; enabled?: boolean } };
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ muted: true, enabled: false });

    await loadAndExpectState(page, () => page.reload(), 'off');
    const after = await page.evaluate(async () => (await fetch('/api/tts/control')).json() as Promise<{ muted?: boolean }>);
    expect(after.muted).toBe(true);
    await closeContextQuietly(context);
  });
});
