/**
 * PAN-6519: delivery metrics in Work → Analytics, in a real browser — 1440 px
 * in light and dark, 390 px without horizontal scroll, keyboard reach of the
 * controls and an issue link, and the loading, empty, denied and
 * Experimental-features-off states. PAN-7338: the steps per week and of one
 * pull request, "Where the time goes".
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) and in its own browser contexts.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * The delivery-metrics route is stubbed with `page.route`, so these checks
 * prove rendering and keyboard behavior over fixture data, never a live
 * measurement. Seeding follows tests/pan-6515-acceptance.spec.ts.
 */

import { test, expect, type Browser, type Locator, type Page, type Route } from '@playwright/test';
import type { DashboardSnapshot, DeliveryAttempt, DeliveryMetricsResponse, DeliveryTimeline } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ANALYTICS = '/work/analytics?project=overdeck';
const METRICS_ROUTE = /\/api\/projects\/overdeck\/delivery-metrics(\?.*)?$/;
const REGISTERED_PROJECTS = [{ key: 'overdeck', name: 'Overdeck', path: '/srv/overdeck', linearTeam: 'PAN' }];

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    backendPanes: [],
    derivedIssueStates: [{ issueId: 'PAN-1', state: 'done' }],
    issues: [{
      id: 'PAN-1', identifier: 'PAN-1', title: 'Restore the last tab', status: 'Done', state: 'done', priority: 3,
      labels: [], url: 'https://example.com/PAN-1', createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(),
    }],
    agents: [],
  } as unknown as DashboardSnapshot;
}

function attempt(issueId: string, over: Partial<DeliveryAttempt>): DeliveryAttempt {
  return {
    issueId, projectKey: 'overdeck', workflow: 'feature', environment: null, requestedAt: NOW - 20 * DAY,
    firstActivityAt: NOW - 10 * DAY, lastActivityAt: NOW - DAY, mergedAt: null, outcome: 'in-flight', firstVerdict: null,
    reviewRuns: 1, interventions: 0, reviewMinutes: null, reopensAfterMerge: null, regressions: null, rollbacks: null,
    cost: { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 },
    ...over,
  };
}

function ready(attempts: DeliveryAttempt[]): DeliveryMetricsResponse {
  return {
    status: 'ready', projectKey: 'overdeck', days: 30, startMs: NOW - 30 * DAY, endMs: NOW, nowMs: NOW,
    captureStartedAt: NOW - 60 * DAY, releaseVerification: false, truncated: false, unavailableSources: [], attempts,
  };
}

const MIN = 60_000;
/** A pull request that merged `weeksAgo` weeks before the last one, on 2026-12-10. */
function timeline(prNumber: number, weeksAgo: number, over: Partial<DeliveryTimeline> = {}): DeliveryTimeline {
  const mergedAt = NOW - 3 * DAY - weeksAgo * 7 * DAY;
  return {
    prNumber, way: 'pipeline', startedAt: mergedAt - 200 * MIN, workStartedAt: mergedAt - 180 * MIN, openedAt: mergedAt - 60 * MIN, mergedAt,
    gateMs: 30 * MIN,
    steps: {
      reviewer: 5 * MIN, model: 50 * MIN, tool: 15 * MIN, gateRunning: 18 * MIN, gateWaiting: 12 * MIN,
      ciRunning: 25 * MIN, runnerWait: 0, reviewWait: 20 * MIN, still: 55 * MIN,
    },
    ...over,
  };
}
const UNKNOWN_GATES: Partial<DeliveryTimeline> = {
  gateMs: null,
  steps: {
    reviewer: 5 * MIN, model: 40 * MIN, tool: 10 * MIN, gateRunning: null, gateWaiting: null, ciRunning: null, runnerWait: null, reviewWait: null, still: null,
  },
};

const ATTEMPTS = [
  attempt('PAN-1', {
    outcome: 'verified', mergedAt: NOW - 12 * DAY, firstVerdict: 'APPROVED', reviewMinutes: 14, reopensAfterMerge: 0,
    cost: { cashUsd: 12.5, planUsd: 30, unknownUsd: 1, unpricedEvents: 0 },
    timelines: [timeline(101, 1, UNKNOWN_GATES), timeline(102, 0)],
  }),
  attempt('PAN-2', { outcome: 'cancelled', workflow: 'fix', cost: { cashUsd: 2, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 } }),
];

async function installFixtures(page: Page, opts: { theme?: 'light' | 'dark'; experimental?: boolean } = {}): Promise<void> {
  const { theme = 'light', experimental = true } = opts;
  const cacheEntry = { data: buildSnapshot(), timestamp: new Date(NOW).toISOString() };
  await page.addInitScript(([entry, scheme]) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', scheme as string);
  }, [cacheEntry, theme] as const);
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({ response, json: { ...json, experimental: { ...json.experimental, experimentalFeatures: experimental } } });
  });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: REGISTERED_PROJECTS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function stubMetrics(page: Page, answer: (route: Route) => Promise<void> | void): Promise<void> {
  await page.route(METRICS_ROUTE, (route) => answer(route));
}

async function newPage(browser: Browser, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  return { context, page: await context.newPage() };
}

/** Attach a screenshot of all of `target`: the panel is taller than the window, which would cut it off. */
async function attachWhole(page: Page, target: Locator, name: string): Promise<void> {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 2400 });
  await test.info().attach(name, { body: await target.screenshot(), contentType: 'image/png' });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6519 delivery metrics in Work Analytics', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`1440 px in ${theme}: totals with cash and plan apart`, async ({ browser }) => {
      const { context, page } = await newPage(browser);
      await installFixtures(page, { theme });
      await stubMetrics(page, (route) => route.fulfill({ json: ready(ATTEMPTS) }));

      await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
      const panel = page.getByTestId('delivery-metrics-panel');
      await expect(panel.getByTestId('delivery-metrics-totals')).toBeVisible({ timeout: 30_000 });
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
      await expect(panel.getByTestId('delivery-cost-cash')).toContainText('Cash (API key)');
      await expect(panel.getByTestId('delivery-cost-cash')).toContainText('14.50');
      await expect(panel.getByTestId('delivery-cost-plan')).toContainText('Plan (estimate)');
      await expect(panel.getByTestId('delivery-cost-plan')).toContainText('30');
      const weeks = panel.getByTestId('delivery-steps-weeks');
      await expect(weeks.getByRole('columnheader')).toHaveText(['Step', /^2026-W50/, /^2026-W49/]);
      await expect(weeks.getByTestId('delivery-step-gates').getByRole('cell')).toHaveText(['30.0', 'Unknown']);
      await attachWhole(page, panel, `delivery-1440-${theme}`);
      await closeContextQuietly(context);
    });
  }

  test('390 px fits without horizontal scroll', async ({ browser }) => {
    const { context, page } = await newPage(browser, { width: 390, height: 844 });
    await installFixtures(page);
    // Six weeks do not fit next to each other, so the weekly table has to scroll by itself.
    const manyWeeks = attempt('PAN-1', { timelines: [0, 1, 2, 3, 4, 5].map((week) => timeline(110 - week, week)) });
    await stubMetrics(page, (route) => route.fulfill({ json: ready([manyWeeks]) }));

    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    const panel = page.getByTestId('delivery-metrics-panel');
    await expect(panel.getByTestId('delivery-metrics-totals')).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByTestId('delivery-steps-weeks').getByRole('columnheader')).toHaveCount(7);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const scrolled = await panel.getByTestId('delivery-steps-weeks').evaluate((table) => {
      const container = table.parentElement!;
      container.scrollLeft = 50;
      const moved = container.scrollLeft;
      container.scrollLeft = 0;
      return moved;
    });
    expect(scrolled).toBe(50);
    await attachWhole(page, panel, 'delivery-390');
    await closeContextQuietly(context);
  });

  test('keyboard reaches the controls, and Enter on an issue link opens the drawer', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await stubMetrics(page, (route) => route.fulfill({ json: ready(ATTEMPTS) }));

    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    const panel = page.getByTestId('delivery-metrics-panel');
    await expect(panel.getByTestId('delivery-metrics-totals')).toBeVisible({ timeout: 30_000 });

    await panel.getByTestId('delivery-metrics-window').focus();
    const active = () => page.evaluate(() => {
      const el = document.activeElement;
      return el?.getAttribute('data-testid') ?? el?.textContent?.trim() ?? '';
    });
    const reached = new Set<string>([await active()]);
    for (let i = 0; i < 12 && !reached.has('Show issues'); i++) {
      await page.keyboard.press('Tab');
      reached.add(await active());
    }
    for (const control of ['delivery-metrics-window', 'delivery-metrics-group-by', 'delivery-metrics-export', 'Show issues']) {
      expect(reached.has(control), `Tab reaches ${control}`).toBe(true);
    }

    // Focus is on the first Show issues control: open it, then Tab to its first issue link.
    await page.keyboard.press('Enter');
    await expect(panel.getByTestId('delivery-metrics-issues')).toBeVisible();
    await page.keyboard.press('Tab');
    expect(await active()).toContain('PAN-1');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('issue-drawer')).toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate(() => `${window.location.pathname}${window.location.search}`)).toContain('/work/analytics?project=overdeck&issue=PAN-1');
    await closeContextQuietly(context);
  });

  test('keyboard reaches Show steps, and Enter shows the steps of the pull request (PAN-7338)', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await stubMetrics(page, (route) => route.fulfill({ json: ready(ATTEMPTS) }));

    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    const panel = page.getByTestId('delivery-metrics-panel');
    await panel.getByTestId('delivery-steps-way').focus({ timeout: 30_000 });
    const button = panel.getByRole('button', { name: 'Show steps' }).first();
    // The issue link of the row, then its button; a scrollable table may take focus too.
    for (let i = 0; i < 5 && !(await button.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    await page.keyboard.press('Enter');
    const steps = panel.getByTestId('delivery-steps-pr-steps');
    await expect(steps.getByTestId('delivery-step-model')).toContainText('50.0');
    await expect(panel.getByRole('button', { name: 'Hide steps' })).toHaveAttribute('aria-expanded', 'true');
    await attachWhole(page, panel.getByTestId('delivery-steps'), 'delivery-steps-open');
    await closeContextQuietly(context);
  });

  test('loading, empty and denied states', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let mode: 'delayed' | 'denied' = 'delayed';
    await stubMetrics(page, async (route) => {
      if (mode === 'delayed') {
        await held;
        await route.fulfill({ json: ready([]) });
      } else {
        await route.fulfill({ status: 403, json: { error: 'insufficient_scope' } });
      }
    });

    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    await expect(page.getByTestId('delivery-metrics-loading')).toBeVisible({ timeout: 30_000 });
    release();
    await expect(page.getByTestId('delivery-metrics-empty')).toContainText('No delivery activity in the last 30 days');

    mode = 'denied';
    await page.reload();
    await expect(page.getByTestId('delivery-metrics-denied')).toBeVisible({ timeout: 30_000 });
    await closeContextQuietly(context);
  });

  test('first numbers: says they are being worked out, then shows them without a reload (PAN-7371)', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    let done = false;
    await stubMetrics(page, (route) =>
      route.fulfill({ json: done ? { ...ready(ATTEMPTS), refreshing: false, timelinesPending: 3 } : { status: 'building', projectKey: 'overdeck' } }));
    let loads = 0;
    page.on('load', () => { loads += 1; });

    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    const panel = page.getByTestId('delivery-metrics-panel');
    await expect(panel.getByTestId('delivery-metrics-building')).toBeVisible({ timeout: 30_000 });
    done = true;
    await expect(panel.getByTestId('delivery-metrics-totals')).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByTestId('delivery-metrics-building')).toHaveCount(0);
    await expect(panel.getByTestId('delivery-steps-pending')).toHaveText('3 merged pull requests are still being measured.');
    expect(loads).toBe(1);
    await closeContextQuietly(context);
  });

  test('with Experimental features off, Analytics shows the unavailable panel with Open Settings', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page, { experimental: false });
    let asked = 0;
    await stubMetrics(page, (route) => {
      asked += 1;
      return route.fulfill({ json: ready(ATTEMPTS) });
    });

    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    const unavailable = page.getByTestId('work-analytics-unavailable');
    await expect(unavailable).toBeVisible({ timeout: 30_000 });
    await expect(unavailable.getByRole('button', { name: 'Open Settings' })).toBeVisible();
    await expect(page.getByTestId('delivery-metrics-panel')).toHaveCount(0);
    expect(asked).toBe(0);
    await closeContextQuietly(context);
  });

  test('the real read route answers the page session with JSON', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board`);
    await expect(page.getByTestId('work-header')).toBeVisible({ timeout: 30_000 });

    // Unstubbed: the isolated home registers no project, so a wired, authorized route answers 404 unknown-project.
    const answer = await page.evaluate(async () => {
      const response = await fetch('/api/projects/no-such-project/delivery-metrics?days=30');
      return { status: response.status, body: await response.json().catch(() => null) };
    });
    expect(answer).toEqual({ status: 404, body: { error: 'unknown-project' } });
    await closeContextQuietly(context);
  });
});
