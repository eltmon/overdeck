/**
 * PAN-6522: customer feedback proposals in Work, in a real browser — the
 * Feedback tab, a keyboard-only Create issue flow, 390 px and 1440 px widths in
 * light and dark, the loading, empty and denied states, and the `issue=` link.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) and in its own browser contexts.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * The feedback routes are stubbed with `page.route`, so these checks prove
 * rendering and keyboard behavior only, never a tracker call. One test asks the
 * real server's routes, unstubbed, to prove they are wired and answer the
 * page's own session with JSON.
 *
 * Seeding follows tests/pan-6515-acceptance.spec.ts: an `addInitScript`
 * snapshot in `pan-snapshot-cache-v1` fills the store, and `/ws/rpc` is closed.
 */

import { test, expect, type Browser, type Page, type Route } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { isGet, nextLoadResponse } from './fixtures/next-response.js';

test.setTimeout(120_000);

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const P1 = '00000000-0000-4000-8000-000000000001';
const P2 = '00000000-0000-4000-8000-000000000002';
const P3 = '00000000-0000-4000-8000-000000000003';
const ENABLED_ROUTE = /\/api\/projects\/feedback-enabled$/;
const READ_ROUTE = /\/api\/projects\/demo\/feedback$/;
const APPROVE_ROUTE = /\/api\/projects\/demo\/feedback\/proposals\/[^/]+\/approve$/;

const REGISTERED_PROJECTS = [{ key: 'demo', name: 'Demo', path: '/srv/demo', linearTeam: 'DEMO' }];
const ISSUE = { issueId: 'DEMO-7', ref: '#7', url: 'https://github.com/acme/demo/issues/7', title: 'CSV export fails', tracker: 'github' };

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    backendPanes: [],
    derivedIssueStates: [],
    issues: [],
    agents: [],
  } as unknown as DashboardSnapshot;
}

function item(id: string, excerpt: string, sourceId = 'support-export') {
  return {
    id,
    sourceId,
    externalId: `T-${id}`,
    url: sourceId === 'manual' ? null : `https://support.example.com/tickets/${id}`,
    receivedAt: new Date(NOW).toISOString(),
    importedAt: new Date(NOW).toISOString(),
    importedBy: 'operator',
    consent: { basis: 'customer-agreed', recordedAt: new Date(NOW).toISOString(), recordedBy: 'operator' },
    excerpt,
    purgedAt: null,
    purgedBy: null,
  };
}

function proposal(id: string, title: string, items: unknown[], over: Record<string, unknown> = {}) {
  return {
    id,
    status: 'open',
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    conversion: null,
    dismissal: null,
    title,
    items,
    uncertain: false,
    ...over,
  };
}

const OPEN = [
  proposal(P1, 'The export button does not work', [
    item('a1', 'The export button does not work. It spins forever on large accounts.'),
    item('a2', 'Export to CSV button broken'),
  ]),
  proposal(P2, 'Dark mode please', [item('b1', 'Dark mode please, the white screen hurts at night.', 'manual')]),
];

const CONVERTED = proposal(P3, ISSUE.title, [item('c1', 'Calendar sync loses events')], {
  status: 'converted',
  conversion: { state: 'created', attempt: 1, createdAt: new Date(NOW).toISOString(), by: 'operator', recovered: false, issue: ISSUE },
});

function view(proposals: unknown[]) {
  return {
    projectKey: 'demo',
    enabled: true,
    tracker: 'github',
    sources: [
      { id: 'manual', kind: 'manual', label: 'Manual', configured: true, valid: true, error: null, consent: 'customer-agreed', itemCount: 1, purgedCount: 0 },
      { id: 'support-export', kind: 'file', label: 'support-export', configured: true, valid: true, error: null, consent: 'per-item', itemCount: 2, purgedCount: 0 },
    ],
    proposals,
    counts: { open: proposals.length, converted: 0, dismissed: 0, items: 3 },
  };
}

async function installFixtures(page: Page, theme: 'light' | 'dark' = 'light'): Promise<void> {
  const cacheEntry = { data: buildSnapshot(), timestamp: new Date(NOW).toISOString() };
  await page.addInitScript(([entry, scheme]) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.theme', scheme as string);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, [cacheEntry, theme] as const);
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({ response, json });
  });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: REGISTERED_PROJECTS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route(ENABLED_ROUTE, (route) => route.fulfill({ json: { projects: [{ projectKey: 'demo', name: 'Demo' }] } }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

/** Stub the read with `answer`; approvals answer DEMO-7 and flip the read to its converted state. */
async function stubFeedback(page: Page, answer: (route: Route, converted: boolean) => Promise<void> | void): Promise<{ approvals: () => unknown[] }> {
  const approvals: unknown[] = [];
  let converted = false;
  await page.route(READ_ROUTE, (route) => answer(route, converted));
  await page.route(APPROVE_ROUTE, async (route) => {
    approvals.push(route.request().postDataJSON());
    converted = true;
    await route.fulfill({ json: { status: 'converted', created: true, issue: ISSUE } });
  });
  return { approvals: () => approvals };
}

function openThenConverted(route: Route, converted: boolean): Promise<void> {
  if (!converted) return route.fulfill({ json: view(OPEN) });
  const done = proposal(P1, ISSUE.title, (OPEN[0] as { items: unknown[] }).items, {
    status: 'converted',
    conversion: { state: 'created', attempt: 1, createdAt: new Date(NOW).toISOString(), by: 'operator', recovered: false, issue: ISSUE },
  });
  return route.fulfill({ json: view([done, OPEN[1]]) });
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

test.describe('PAN-6522 customer feedback in Work', () => {
  test('the Feedback tab shows the project\'s two proposals', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await stubFeedback(page, (route) => route.fulfill({ json: view(OPEN) }));

    const read = nextLoadResponse(page, isGet(READ_ROUTE));
    await page.goto(`${dashboard.baseUrl}/work/feedback?project=demo`);
    await expect(page.getByTestId('work-tab-feedback')).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await read;
    await expect(page.getByTestId('feedback-proposal')).toHaveCount(2);
    await expect(page.getByTestId('feedback-proposal').first()).toContainText('The export button does not work');
    await closeContextQuietly(context);
  });

  test('keyboard only: expand, Create issue, type a title, confirm', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    const stub = await stubFeedback(page, openThenConverted);

    await page.goto(`${dashboard.baseUrl}/work/feedback?project=demo`);
    await expect(page.getByTestId('feedback-proposal')).toHaveCount(2, { timeout: 30_000 });

    type Target = { testId?: string; tag?: string; text?: string; type?: string };
    const isActive = (target: Target) => page.evaluate((t) => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return false;
      if (t.testId !== undefined && el.getAttribute('data-testid') !== t.testId) return false;
      if (t.tag !== undefined && el.tagName !== t.tag) return false;
      if (t.text !== undefined && el.textContent !== t.text) return false;
      if (t.type !== undefined && el.getAttribute('type') !== t.type) return false;
      return true;
    }, target);
    const tabUntil = async (target: Target) => {
      for (let i = 0; i < 40 && !(await isActive(target)); i++) await page.keyboard.press('Tab');
      expect(await isActive(target)).toBe(true);
    };

    // Start from the Feedback view tab, then move by Tab alone.
    await page.getByTestId('work-tab-feedback').focus();
    await tabUntil({ testId: 'feedback-proposal-toggle' });
    const toggle = page.getByTestId('feedback-proposal-toggle').first();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    await tabUntil({ tag: 'BUTTON', text: 'Create issue' });
    await page.keyboard.press('Enter');
    await tabUntil({ tag: 'INPUT', type: 'text' });
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('CSV export fails');
    await tabUntil({ tag: 'BUTTON', text: 'Create issue in GitHub' });
    await page.keyboard.press('Enter');

    await expect.poll(() => stub.approvals().length).toBe(1);
    expect(stub.approvals()[0]).toEqual({ title: 'CSV export fails' });
    await expect(page.getByTestId('feedback-converted').first()).toContainText('Created DEMO-7');
    await closeContextQuietly(context);
  });

  for (const theme of ['light', 'dark'] as const) {
    for (const width of [390, 1440]) {
      test(`fits at ${width} px in ${theme}`, async ({ browser }) => {
        const { context, page } = await newPage(browser, { width, height: 900 });
        await installFixtures(page, theme);
        await stubFeedback(page, (route) => route.fulfill({ json: view(OPEN) }));

        const read = nextLoadResponse(page, isGet(READ_ROUTE));
        await page.goto(`${dashboard.baseUrl}/work/feedback?project=demo`);
        const panel = page.getByTestId('feedback-view');
        await expect(panel).toBeVisible({ timeout: 30_000 });
        await read;
        expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
        await page.getByTestId('feedback-proposal-toggle').first().click();
        await expect(page.getByTestId('feedback-proposal').first()).toBeVisible();
        const fits = await panel.evaluate((el) => el.scrollWidth <= el.clientWidth);
        expect(fits).toBe(true);
        await test.info().attach(`feedback-${width}-${theme}`, { body: await panel.screenshot(), contentType: 'image/png' });
        await closeContextQuietly(context);
      });
    }
  }

  test('loading, empty and denied states', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let mode: 'delayed' | 'denied' = 'delayed';
    await stubFeedback(page, async (route) => {
      if (mode === 'delayed') {
        // Held, then answered with no proposals: loading first, then empty.
        await held;
        await route.fulfill({ json: view([]) });
      } else {
        await route.fulfill({ status: 403, json: { error: 'insufficient_scope' } });
      }
    });

    await page.goto(`${dashboard.baseUrl}/work/feedback?project=demo`);
    await expect(page.getByTestId('feedback-loading')).toBeVisible({ timeout: 30_000 });
    release();
    await expect(page.getByTestId('feedback-empty')).toBeVisible();

    mode = 'denied';
    await page.reload();
    await expect(page.getByTestId('feedback-denied')).toBeVisible({ timeout: 30_000 });
    await closeContextQuietly(context);
  });

  test('issue= puts the proposal converted into that issue first', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await stubFeedback(page, (route) => route.fulfill({ json: view([...OPEN, CONVERTED]) }));

    await page.goto(`${dashboard.baseUrl}/work/feedback?project=demo&issue=DEMO-7`);
    const first = page.getByTestId('feedback-proposal').first();
    await expect(first).toHaveAttribute('data-highlighted', 'true', { timeout: 30_000 });
    await expect(first).toHaveAttribute('data-proposal-id', P3);
    await expect(first.getByTestId('feedback-converted')).toContainText('Created DEMO-7');
    await closeContextQuietly(context);
  });

  test('the real routes answer the page session with JSON', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.unroute(ENABLED_ROUTE);
    await page.goto(`${dashboard.baseUrl}/work/board`);
    await expect(page.locator('[data-testid^="kanban-column-"]').first()).toBeVisible({ timeout: 30_000 });

    // Unstubbed: the isolated home registers no project, so the list is empty and a project read answers 404.
    const answers = await page.evaluate(async () => {
      const enabled = await fetch('/api/projects/feedback-enabled');
      const read = await fetch('/api/projects/no-such-project/feedback');
      return [
        { status: enabled.status, body: await enabled.json().catch(() => null) },
        { status: read.status, body: await read.json().catch(() => null) },
      ];
    });
    expect(answers).toEqual([
      { status: 200, body: { projects: [] } },
      { status: 404, body: { error: 'unknown-project' } },
    ]);
    await closeContextQuietly(context);
  });
});
