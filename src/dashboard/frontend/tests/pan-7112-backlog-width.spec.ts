/**
 * PAN-7112 WI-4: Backlog fits its page (FR-1): the list, an open issue panel, the full map and the
 * Waves forecast. The Lanes forecast is a timeline in a box that scrolls sideways by design (D-5),
 * so only the box is checked there.
 *
 * Seeded as in tests/pan-6981-backlog-sort.spec.ts. `npm run build` first.
 */
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { SWEEP_VIEWPORT, setPageWidth, sweepPage } from './fixtures/page-sweep.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const TITLE = 'The list, the issue panel and the map stay readable when both side panels are open beside the page';
const STATE = {
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: true, objection: false, epic: false, gate: 'auto' as const,
};

function ranked(issueId: string, rank: number, extra: Record<string, unknown> = {}) {
  return {
    issueId, title: `${TITLE} (${issueId})`, rank, place: rank, line: null, wait: null, frees: [], blockers: [], heldZones: [],
    size: 'M', importance: 'medium', score: 90 - rank, condition: 'ok', dependsOn: [], effectiveZones: [], suggestedZones: [],
    why: `Rank ${rank}: other pages wait for this one, and it touches a code area that several issues share.`,
    gate: 'auto', planning: 'planned', isEpic: false, inPipeline: false, hasPrd: false, ready: true, state: STATE, ...extra,
  };
}

const ZONE = { id: 'page-layout', title: 'Page layouts of the dashboard', paths: ['src/dashboard/frontend/src/**'], source: 'operator' };
const IN_ZONE = { effectiveZones: [{ zone: ZONE.id, source: 'plan' }] };
const needs = (from: string, to: string) => ({ from, to, type: 'unblocks', source: 'github-ref', confidence: 1 });

// PAN-7302 waits for PAN-7301 and frees PAN-7303; PAN-7304 shares the area.
const SEQUENCE = {
  nodes: [
    ranked('PAN-7301', 1, { ...IN_ZONE, line: 1, frees: ['PAN-7302'] }),
    ranked('PAN-7302', 2, { ...IN_ZONE, dependsOn: ['PAN-7301'], blockers: ['PAN-7301'], frees: ['PAN-7303'], wait: { kind: 'blocked-by', blockers: ['PAN-7301'] } }),
    ranked('PAN-7303', 3, { dependsOn: ['PAN-7302'], blockers: ['PAN-7302'], wait: { kind: 'blocked-by', blockers: ['PAN-7302'] } }),
    ranked('PAN-7304', 4, IN_ZONE),
  ],
  edges: [needs('PAN-7301', 'PAN-7302'), needs('PAN-7302', 'PAN-7303')],
  zones: [ZONE],
  unranked: ['PAN-7380', 'PAN-7381'].map((issueId) => ({
    issueId, title: `${TITLE} (${issueId})`, isEpic: false, inPipeline: false, hasPrd: false, ready: false, state: { ...STATE, ready: false, planned: false, released: false },
  })),
  project: 'overdeck', autoPickupBacklog: false, slots: { inUse: 4, free: 1 },
};

const forecastNode = (issue: string, extra: Record<string, unknown> = {}) => ({ issue, title: `${TITLE} (${issue})`, size: 'M', ...extra });
const FORECAST = {
  n: 5,
  inFlight: [forecastNode('PAN-7399')],
  waves: [
    [forecastNode('PAN-7301'), forecastNode('PAN-7304', { waitReason: { kind: 'zone-busy', zone: ZONE.id, zoneTitle: ZONE.title, holder: 'PAN-7301' } })],
    [forecastNode('PAN-7302', { waitReason: { kind: 'blocked-by', blockers: ['PAN-7301'] } })],
    [forecastNode('PAN-7303', { waitReason: { kind: 'blocked-by', blockers: ['PAN-7302'] } })],
  ],
  // Four blocks of three units on each of the five lanes: 12 units, wider than a narrow page.
  lanes: { makespan: 12, blocks: Array.from({ length: 20 }, (_, i) => forecastNode(`PAN-${7400 + i}`, { lane: i % 5, start: Math.floor(i / 5) * 3, end: Math.floor(i / 5) * 3 + 3 })) },
};

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const row = (page: Page, issueId: string) => page.locator(`[data-testid="backlog-row"][data-issue-id="${issueId}"]`);
const panel = (page: Page) => page.getByTestId('backlog-issue-panel');

async function openBacklog(page: Page): Promise<void> {
  await seedEmptySnapshot(page);
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  await page.route('**/api/backlog/sequence*', (route) => route.fulfill({ json: SEQUENCE }));
  await page.route('**/api/backlog/sequencer-status*', (route) => route.fulfill({ json: { running: false, total: 0, processed: 0, startedAt: null } }));
  await page.route('**/api/backlog/forecast*', (route) => route.fulfill({ json: FORECAST }));
  await page.route('**/api/orders*', (route) => route.fulfill({ json: { books: [] } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/backlog`, { waitUntil: 'domcontentloaded' });
  await setPageWidth(page, 1656);
  await expect(page.getByTestId('backlog-row')).toHaveCount(6, { timeout: 30_000 });
}

async function openPanel(page: Page): Promise<void> {
  await row(page, 'PAN-7302').click();
  await expect(panel(page)).toContainText('PAN-7302');
  await expect(panel(page).getByTestId('map-box').first()).toBeVisible();
}

test('the list sweeps clean', async ({ page }) => {
  await openBacklog(page);
  await expect(row(page, 'PAN-7301')).toBeVisible();
  await expect(row(page, 'PAN-7380')).toBeVisible();
  expect(await sweepPage(page)).toEqual([]);
});

test('an open issue panel sweeps clean, and covers the page at 736 px and below', async ({ page }) => {
  await openBacklog(page);
  await openPanel(page);
  expect(await sweepPage(page)).toEqual([]);

  for (const width of [736, 480, 375, 360]) {
    await setPageWidth(page, width);
    const boxes = await panel(page).evaluate((el) => {
      const box = (target: Element) => { const r = target.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); };
      return { panel: box(el), page: box(document.querySelector('[data-testid="backlog-page"]')!) };
    });
    // PAN-6396: the panel covers the whole Backlog page, its header too.
    expect(boxes.panel, `${width} px`).toEqual(boxes.page);
  }
});

test('the full map sweeps clean', async ({ page }) => {
  await openBacklog(page);
  await openPanel(page);
  await panel(page).getByRole('button', { name: 'Full map' }).click();
  const box = (issueId: string) => page.getByTestId('backlog-full-map').locator(`[data-testid="map-box"][data-issue-id="${issueId}"]`);
  await expect(box('PAN-7301')).toBeVisible();
  await expect(box('PAN-7303')).toBeVisible();
  expect(await sweepPage(page)).toEqual([]);

  await panel(page).getByRole('button', { name: 'Close' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(box('PAN-7301')).toBeVisible();
  expect(await sweepPage(page)).toEqual([]);
});

test('the Waves forecast sweeps clean', async ({ page }) => {
  await openBacklog(page);
  await page.getByRole('button', { name: 'Forecast', exact: true }).click();
  await expect(page.getByTestId('forecast-box')).toHaveCount(5);
  await expect(page.getByRole('region', { name: 'Wave 3' })).toBeVisible();
  expect(await sweepPage(page)).toEqual([]);
});

test('the Lanes timeline scrolls in its own box and never widens a 480 px page', async ({ page }) => {
  await openBacklog(page);
  await page.getByRole('button', { name: 'Forecast', exact: true }).click();
  await page.getByRole('button', { name: 'Lanes', exact: true }).click();
  const lanes = page.getByTestId('forecast-lanes');
  await expect(lanes.getByRole('button')).toHaveCount(20);
  await setPageWidth(page, 480);

  const measured = await lanes.evaluate((el) => {
    const backlog = document.querySelector('[data-testid="backlog-page"]')!;
    const overflowing = [backlog, ...backlog.querySelectorAll('*')].filter((node) => node !== el && !el.contains(node)
      && node.scrollWidth > node.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(node).overflowX));
    return {
      pageOverflow: backlog.scrollWidth - backlog.clientWidth,
      otherScrollers: overflowing.length,
      right: backlog.getBoundingClientRect().right - el.getBoundingClientRect().right,
      left: el.getBoundingClientRect().left - backlog.getBoundingClientRect().left,
      timelineScrolls: el.scrollWidth > el.clientWidth,
    };
  });
  expect(measured.pageOverflow).toBeLessThanOrEqual(0);
  expect(measured.otherScrollers).toBe(0);
  expect(measured.right).toBeGreaterThanOrEqual(0);
  expect(measured.left).toBeGreaterThanOrEqual(0);
  expect(measured.timelineScrolls).toBe(true);
});
