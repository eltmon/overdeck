/**
 * PAN-6511: answering a Board card's question inline (BoardDecision), and the
 * ready card's Review changes button, in a real browser — a keyboard-only
 * answer, narrow dark width, a denied send, the empty and not-yet-loaded
 * states, and Review changes opening the drawer's Changes tab.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) and in its own browser contexts.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * Seeding follows tests/pan-6510-work.spec.ts: `EventRouter` reads the
 * `pan-snapshot-cache-v1` localStorage entry on mount, so an
 * `addInitScript`-seeded snapshot fills the store instantly; `/ws/rpc` is
 * closed so the real (empty) bootstrap never replaces it.
 */

import { test, expect, type Browser, type Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { isGet, nextLoadResponse } from './fixtures/next-response.js';

test.setTimeout(120_000);

const NOW = Date.parse('2026-12-13T12:00:00.000Z');

const REGISTERED_PROJECTS = [
  { key: 'overdeck', name: 'Overdeck', path: '/srv/overdeck', linearTeam: 'PAN' },
];

function issue(identifier: string, title: string, overrides: Record<string, unknown> = {}) {
  return {
    id: identifier,
    identifier,
    title,
    status: 'In Review',
    state: 'in_review',
    priority: 3,
    labels: [],
    url: `https://example.com/${identifier}`,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

const QUESTION_AGENT = {
  id: 'agent-pan-1',
  issueId: 'PAN-1',
  status: 'running',
  role: 'work',
  pendingInputKinds: ['askUserQuestion'],
  pendingAskUserQuestion: {
    toolUseId: 'tu-1',
    askedAt: new Date(NOW).toISOString(),
    questions: [{ question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }],
  },
};

const READY_PAN_2_DERIVED = {
  issueId: 'PAN-2',
  state: 'ready',
  pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'green', mergeable: true },
};

function buildSnapshot(opts: { withAgent?: boolean } = {}): DashboardSnapshot {
  const { withAgent = true } = opts;
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    backendPanes: [],
    derivedIssueStates: [READY_PAN_2_DERIVED],
    issues: [issue('PAN-1', 'Fix the Board header'), issue('PAN-2', 'Ship it')],
    agents: withAgent ? [QUESTION_AGENT] : [],
  } as unknown as DashboardSnapshot;
}

async function installFixtures(
  page: Page,
  opts: { withAgent?: boolean; theme?: 'light' | 'dark' } = {},
): Promise<void> {
  const { withAgent = true, theme = 'light' } = opts;
  const cacheEntry = { data: buildSnapshot({ withAgent }), timestamp: new Date(NOW).toISOString() };
  await page.addInitScript(([entry, scheme]) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', scheme as string);
  }, [cacheEntry, theme] as const);
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({ response, json });
  });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: REGISTERED_PROJECTS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function newPage(browser: Browser, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  return { context, page: await context.newPage() };
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6511 Board answers', () => {
  test('a keyboard-only answer posts once and never opens the question modal', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    let answerRequests = 0;
    await page.route('**/api/agents/*/answer-question', async (route) => {
      answerRequests += 1;
      expect(route.request().postDataJSON()).toEqual(expect.objectContaining({ answers: ['Postgres'] }));
      await route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${dashboard.baseUrl}/work/board`);
    const card = page.getByTestId('board-decision');
    await expect(card).toBeVisible({ timeout: 30_000 });

    const postgresOption = card.getByRole('button', { name: /Postgres/ });
    await postgresOption.focus();
    await page.keyboard.press('Space');
    await expect(postgresOption).toHaveAttribute('aria-pressed', 'true');

    const sendButton = card.getByRole('button', { name: 'Send' });
    await sendButton.focus();
    await page.keyboard.press('Enter');

    await expect.poll(() => answerRequests).toBe(1);
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);
    await closeContextQuietly(context);
  });

  test('the board-decision card fits at 390 px in dark', async ({ browser }) => {
    const { context, page } = await newPage(browser, { width: 390, height: 844 });
    await installFixtures(page, { theme: 'dark' });
    await page.goto(`${dashboard.baseUrl}/work/board`);

    await expect(page.getByTestId('board-decision')).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true);
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(390);
    await closeContextQuietly(context);
  });

  test('a denied answer shows the error and keeps the typed text', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.route('**/api/agents/*/answer-question', (route) =>
      route.fulfill({ status: 403, json: { error: 'Forbidden' } }));

    await page.goto(`${dashboard.baseUrl}/work/board`);
    const card = page.getByTestId('board-decision');
    await expect(card).toBeVisible({ timeout: 30_000 });

    await card.getByLabel('Your answer').fill('Use Postgres');
    await card.getByRole('button', { name: 'Send' }).click();

    const alert = card.getByRole('alert');
    await expect(alert).toContainText('Forbidden');
    await expect(card.getByLabel('Your answer')).toHaveValue('Use Postgres');
    await closeContextQuietly(context);
  });

  test('no agents renders no strip but shows the Board columns; a never-bootstrapped page shows the skeleton', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page, { withAgent: false });
    await page.goto(`${dashboard.baseUrl}/work/board`);

    await expect(page.locator('[data-testid^="kanban-column-"]').first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-component="needs-you-strip"]')).toHaveCount(0);
    await expect(page.getByTestId('board-decision')).toHaveCount(0);
    await closeContextQuietly(context);
  });

  test('a page with no cached snapshot and a stalled RPC connection shows the Board skeleton, never a board-decision', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    // No addInitScript seeding here: the store starts unbootstrapped. The WS
    // route accepts the connection but never forwards it to the real server
    // and never replies, so getSnapshot's RPC call hangs — bootstrapComplete
    // stays false for as long as this test looks (PAN-6511 D-9 fallback: hold
    // the loading state by never resolving it, rather than racing a timer).
    await page.route('**/api/settings', async (route) => {
      const fetched = await fetchForRoute(route, (response) => response.json());
      if (!fetched) return;
      const { response, body: json } = fetched;
      await route.fulfill({ response, json });
    });
    await page.route('**/api/registered-projects', (route) => route.fulfill({ json: REGISTERED_PROJECTS }));
    await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
    await page.routeWebSocket(/\/ws\/rpc/, () => { /* accept and stay silent — never close, never reply */ });

    await page.goto(`${dashboard.baseUrl}/work/board`);
    await expect(page.locator('.animate-pulse').first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid^="issue-card-"]')).toHaveCount(0);
    await expect(page.getByTestId('board-decision')).toHaveCount(0);
    await closeContextQuietly(context);
  });

  test('Review changes on a ready card opens the drawer on the Changes tab', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    const shell = nextLoadResponse(page, isGet('/api/registered-projects'));
    await page.goto(`${dashboard.baseUrl}/work/board`);
    await shell;

    await page.getByTestId('board-review-changes-PAN-2').click();
    await expect(page.getByTestId('drawer-tab-changes')).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await closeContextQuietly(context);
  });
});
