/**
 * PAN-6510: the Work destination (Board, List, Merge, Loop and Analytics) in a real browser —
 * legacy redirects, keyboard tabs with carried filters and Back, narrow and wide widths in
 * light and dark, and the empty and denied states.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's
 * live dashboard on :3011) and in its own browser contexts. `npm run build` first: the
 * fixture serves the built frontend from `dist`.
 *
 * Seeding: `EventRouter` reads the `pan-snapshot-cache-v1` localStorage entry on mount, so an
 * `addInitScript`-seeded snapshot fills the store; `/ws/rpc` is closed so the real (empty)
 * bootstrap never replaces it (pan-4523-river-bands.spec.ts).
 */

import { test, expect, type Browser, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

const NOW = Date.parse('2026-12-13T12:00:00.000Z');

const REGISTERED_PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/srv/overdeck', linearTeam: 'PAN' },
  { key: 'ops', name: 'Operations', path: '/srv/ops', linearTeam: 'OPS' },
];

function buildSnapshot(withIssues: boolean): DashboardSnapshot {
  const issue = (identifier: string, title: string) => ({
    id: identifier,
    identifier,
    title,
    status: 'Todo',
    state: 'todo',
    priority: 3,
    labels: [],
    url: `https://example.com/${identifier}`,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  });
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    backendPanes: [],
    derivedIssueStates: [],
    issues: withIssues ? [issue('PAN-1', 'Fix the Board header'), issue('OPS-2', 'Rotate keys')] : [],
    agents: [],
  } as unknown as DashboardSnapshot;
}

async function installFixtures(
  page: Page,
  opts: { withIssues?: boolean; experimental?: boolean; theme?: 'light' | 'dark' } = {},
): Promise<void> {
  const { withIssues = true, experimental = true, theme = 'light' } = opts;
  const cacheEntry = { data: buildSnapshot(withIssues), timestamp: new Date(NOW).toISOString() };
  await page.addInitScript(([entry, scheme]) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', scheme as string);
  }, [cacheEntry, theme] as const);
  const settings = await (await page.request.get(`${dashboard.baseUrl}/api/settings`)).json();
  await page.route('**/api/settings', (route) => route.fulfill({
    json: { ...settings, experimental: { ...settings.experimental, experimentalFeatures: experimental } },
  }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: REGISTERED_PROJECTS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function newPage(browser: Browser, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const close = async () => {
    // Closing the context disposes responses that the settings route may still be reading.
    await page.unrouteAll({ behavior: 'wait' });
    await context.close();
  };
  return { page, close };
}

function pathAndSearch(page: Page): string {
  const url = new URL(page.url());
  return `${url.pathname}${url.search}`;
}

/** The path and its query parameters, in key order (filters may be written in either order). */
function route(page: Page): { path: string; params: Record<string, string> } {
  const url = new URL(page.url());
  return { path: url.pathname, params: Object.fromEntries([...url.searchParams].sort(([a], [b]) => a.localeCompare(b))) };
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6510 Work destination', () => {
  test('legacy Board, Pipeline, Awaiting Merge and Loop links open their Work tab', async ({ browser }) => {
    const { page, close } = await newPage(browser);
    await installFixtures(page);
    for (const [from, to, tab] of [
      ['/board', '/work/board', 'board'],
      ['/pipeline?phase=ship', '/work/list?phase=ship', 'list'],
      ['/awaiting-merge?issue=PAN-1', '/work/merge?issue=PAN-1', 'merge'],
      ['/loop', '/work/loop', 'loop'],
    ] as const) {
      await page.goto(`${dashboard.baseUrl}${from}`);
      await expect(page.getByTestId(`work-tab-${tab}`)).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
      await expect.poll(() => pathAndSearch(page)).toBe(to);
    }
    await close();
  });

  test('tabs, search, project and G B keep the filters, and Back restores them', async ({ browser }) => {
    const { page, close } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board`);
    await expect(page.getByTestId('issue-card-PAN-1')).toBeVisible({ timeout: 30_000 });

    await page.getByTestId('work-tab-board').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('work-tab-list')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('work-tab-list')).toBeFocused();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/work/list');

    await page.getByTestId('work-search').fill('board');
    await page.getByTestId('work-project').selectOption('overdeck');
    await expect(page.getByTestId('work-filter-indicator')).toContainText('Filtered by Overdeck matching “board”');
    await expect.poll(() => route(page)).toEqual({ path: '/work/list', params: { project: 'overdeck', q: 'board' } });

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('g');
    await page.keyboard.press('b');
    await expect(page.getByTestId('work-tab-board')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => route(page)).toEqual({ path: '/work/board', params: { project: 'overdeck', q: 'board' } });
    await expect(page.getByTestId('issue-card-PAN-1')).toBeVisible();
    await expect(page.getByTestId('issue-card-OPS-2')).toHaveCount(0);

    await page.goBack();
    await expect(page.getByTestId('work-tab-list')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => route(page)).toEqual({ path: '/work/list', params: { project: 'overdeck', q: 'board' } });
    await expect(page.getByTestId('work-search')).toHaveValue('board');
    await expect(page.getByTestId('work-project')).toHaveValue('overdeck');
    await close();
  });

  test('the Work header fits at 390 and 1440 px in light and dark', async ({ browser }) => {
    for (const theme of ['light', 'dark'] as const) {
      const { page, close } = await newPage(browser, { width: 390, height: 844 });
      await installFixtures(page, { theme });
      await page.goto(`${dashboard.baseUrl}/work/board`);
      for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
        await page.setViewportSize(viewport);
        await expect(page.getByTestId('work-header')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId('work-tabs')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
        const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(scrollWidth, `${theme} at ${viewport.width} px`).toBeLessThanOrEqual(viewport.width);
      }
      await close();
    }
  });

  test('an empty Board shows its columns, and Analytics says it is unavailable when off', async ({ browser }) => {
    const { page, close } = await newPage(browser);
    await installFixtures(page, { withIssues: false, experimental: false });
    await page.goto(`${dashboard.baseUrl}/work/board`);
    await expect(page.locator('[data-testid^="kanban-column-"]').first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid^="issue-card-"]')).toHaveCount(0);
    await expect(page.getByTestId('work-tab-analytics')).toHaveCount(0);

    await page.goto(`${dashboard.baseUrl}/work/analytics?project=overdeck`);
    await expect(page.getByTestId('work-analytics-unavailable')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Open Settings' })).toBeVisible();
    expect(pathAndSearch(page)).toBe('/work/analytics?project=overdeck');
    await close();
  });
});
