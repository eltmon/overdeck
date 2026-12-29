/**
 * PAN-6515: acceptance results in Work, in a real browser — the FR-5 deep
 * link, keyboard-only expand and Replay, 390 px and 1440 px widths in light
 * and dark, and the loading, empty and denied states.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) and in its own browser contexts.
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * The acceptance routes are stubbed with `page.route`, so these checks prove
 * rendering and keyboard behavior only, never a live evaluation. One test asks
 * the real server's read route once, unstubbed, to prove the route is wired
 * and answers the page's own session with JSON.
 *
 * PAN-7865 adds the follow-up control: preview, choice of a target and send, by
 * keyboard only, at both widths.
 *
 * Seeding follows tests/pan-6511-board-answers.spec.ts: an `addInitScript`
 * snapshot in `pan-snapshot-cache-v1` fills the store, and `/ws/rpc` is closed.
 */

import { test, expect, type Browser, type Page, type Route } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { nextResponse } from './fixtures/next-response.js';

test.setTimeout(120_000);

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const HEAD = '9f8e7d6c'.padEnd(40, '0');
const OLD = '1a2b3c4d'.padEnd(40, '0');
const DEEP_LINK = '/work/board?project=overdeck&issue=PAN-1&tab=acceptance';
const READ_ROUTE = /\/api\/projects\/overdeck\/acceptance(\?.*)?$/;
const REPLAY_ROUTE = /\/api\/projects\/overdeck\/acceptance\/[^/]+\/[^/]+\/replay$/;
const EVIDENCE_ROUTE = /\/api\/projects\/overdeck\/acceptance\/[^/]+\/[^/]+\/evidence\?/;

const FOLLOW_UP_ROUTE = /\/api\/projects\/overdeck\/acceptance\/[^/]+\/[^/]+\/follow-up(\?.*)?$/;

const REGISTERED_PROJECTS = [{ key: 'overdeck', name: 'Overdeck', path: '/srv/overdeck', linearTeam: 'PAN' }];

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    backendPanes: [],
    derivedIssueStates: [{ issueId: 'PAN-1', state: 'in-review' }],
    issues: [{
      id: 'PAN-1',
      identifier: 'PAN-1',
      title: 'Restore the last tab',
      status: 'In Review',
      state: 'in_review',
      priority: 3,
      labels: [],
      url: 'https://example.com/PAN-1',
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
    }],
    agents: [],
  } as unknown as DashboardSnapshot;
}

function receipt(commit: string, outcome: 'pass' | 'fail', observations: unknown[] = []) {
  return {
    evaluationId: '11111111-1111-4111-8111-111111111111',
    scenarioDigest: 'sha256:a',
    replayOf: null,
    commit,
    outcome,
    reason: null,
    detail: null,
    observations,
    startedAt: new Date(NOW).toISOString(),
    finishedAt: new Date(NOW).toISOString(),
    durationMs: 1200,
    evidence: [{ name: 'evaluator.log', bytes: 42 }],
    dropped: [],
    replayable: true,
  };
}

function readyView(criteria: unknown[]) {
  const counts = { passed: 0, failed: 0, absent: 0, stale: 0, unavailable: 0 } as Record<string, number>;
  for (const c of criteria as Array<{ status: string }>) counts[c.status] += 1;
  return { issueId: 'PAN-1', status: 'ready', head: { sha: HEAD, source: 'workspace' }, criteria, counts, replays: [] };
}

const CRITERIA = [
  {
    itemId: 'intake', subItemId: 'intake.ac1', title: 'Restores the last tab after a refresh', scenarioId: 'restore-tab',
    status: 'passed', reason: null, receipt: receipt(HEAD, 'pass'), receiptCount: 1,
  },
  {
    itemId: 'intake', subItemId: 'intake.ac2', title: 'Retries once', scenarioId: 'retry-once',
    status: 'failed', reason: null, receiptCount: 1,
    receipt: receipt(HEAD, 'fail', [{ name: 'runs', expected: '1 run(s), 0 rejected', actual: '2 run(s), 0 rejected', passed: false }]),
  },
  {
    itemId: 'intake', subItemId: 'intake.ac3', title: 'Keeps the filter', scenarioId: 'keep-filter',
    status: 'stale', reason: 'older-commit', receipt: receipt(OLD, 'pass'), receiptCount: 1,
  },
];

function projectBody(view: unknown) {
  return { projectKey: 'overdeck', enabled: true, issues: { 'PAN-1': view } };
}

async function installFixtures(page: Page, theme: 'light' | 'dark' = 'light'): Promise<void> {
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
    await route.fulfill({ response, json });
  });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: REGISTERED_PROJECTS }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

/** Stub the read; `answer` is called per request. Replay and evidence get fixed answers. */
async function stubAcceptance(page: Page, answer: (route: Route) => Promise<void> | void): Promise<{ replays: () => number }> {
  let replays = 0;
  await page.route(READ_ROUTE, (route) => answer(route));
  await page.route(REPLAY_ROUTE, async (route) => {
    replays += 1;
    await route.fulfill({ status: 202, json: { status: 'started', job: {} } });
  });
  await page.route(EVIDENCE_ROUTE, (route) =>
    route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: 'runs: expected 1 run(s), actual 2 run(s)' }));
  return { replays: () => replays };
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

test.describe('PAN-6515 acceptance results in Work', () => {
  test('the deep link opens the drawer on Changes → Acceptance', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await stubAcceptance(page, (route) => route.fulfill({ json: projectBody(readyView(CRITERIA)) }));

    await page.goto(`${dashboard.baseUrl}${DEEP_LINK}`);
    const panel = page.getByTestId('issue-changes-acceptance');
    await expect(panel).toBeVisible({ timeout: 30_000 });
    // PAN-7016: the toggle renders only once the acceptance read resolves; the panel itself can mount earlier.
    await expect(panel.getByTestId('acceptance-toggle')).toBeVisible();
    await expect(panel.getByTestId('acceptance-criterion')).toHaveCount(3);
    await expect(panel.getByTestId('acceptance-criterion').nth(2)).toContainText('Results are for 1a2b3c4d; the current head is 9f8e7d6c');
    await closeContextQuietly(context);
  });

  test('keyboard only: expand, then Replay keeps focus and the URL', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    const stub = await stubAcceptance(page, (route) => route.fulfill({ json: projectBody(readyView(CRITERIA)) }));

    await page.goto(`${dashboard.baseUrl}${DEEP_LINK}`);
    const panel = page.getByTestId('issue-changes-acceptance');
    await expect(panel).toBeVisible({ timeout: 30_000 });
    // PAN-7016: the toggle renders only once the acceptance read resolves; the panel itself can mount earlier.
    await expect(panel.getByTestId('acceptance-toggle')).toBeVisible();
    const searchBefore = await page.evaluate(() => window.location.search);

    // Start from the Acceptance view tab, then move by Tab alone.
    await page.getByRole('tab', { name: 'Acceptance' }).focus();
    const isActive = (testId: string) => page.evaluate((id) => document.activeElement?.getAttribute('data-testid') === id, testId);
    for (let i = 0; i < 10 && !(await isActive('acceptance-toggle')); i++) await page.keyboard.press('Tab');
    expect(await isActive('acceptance-toggle')).toBe(true);

    // The full variant starts expanded: Enter collapses, Enter expands again.
    const toggle = panel.getByTestId('acceptance-toggle');
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    for (let i = 0; i < 10 && !(await isActive('acceptance-replay')); i++) await page.keyboard.press('Tab');
    expect(await isActive('acceptance-replay')).toBe(true);
    // The replay's 202 refetches the acceptance read; check focus and URL after that render (PAN-7031).
    const refetched = nextResponse(page, (request) => stub.replays() === 1 && request.method() === 'GET' && READ_ROUTE.test(request.url()));
    await page.keyboard.press('Enter');

    await refetched;
    expect(stub.replays()).toBe(1);
    await expect(panel.getByTestId('acceptance-replay').first()).toBeFocused();
    expect(await page.evaluate(() => window.location.search)).toBe(searchBefore);
    await closeContextQuietly(context);
  });

  for (const theme of ['light', 'dark'] as const) {
    for (const width of [390, 1440]) {
      test(`fits at ${width} px in ${theme}`, async ({ browser }) => {
        const { context, page } = await newPage(browser, { width, height: 900 });
        await installFixtures(page, theme);
        await stubAcceptance(page, (route) => route.fulfill({ json: projectBody(readyView(CRITERIA)) }));

        await page.goto(`${dashboard.baseUrl}${DEEP_LINK}`);
        const panel = page.getByTestId('issue-changes-acceptance');
        await expect(panel).toBeVisible({ timeout: 30_000 });
        // PAN-7016: the toggle renders only once the acceptance read resolves; the panel itself can mount earlier.
        await expect(panel.getByTestId('acceptance-toggle')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
        await expect(panel.getByTestId('acceptance-status')).toHaveText(['passed', 'failed', 'stale']);
        const fits = await panel.evaluate((el) => el.scrollWidth <= el.clientWidth);
        expect(fits).toBe(true);
        await test.info().attach(`acceptance-${width}-${theme}`, { body: await panel.screenshot(), contentType: 'image/png' });
        await closeContextQuietly(context);
      });
    }
  }

  for (const width of [390, 1440]) {
    test(`keyboard only at ${width} px: preview, choose a target and send a follow-up`, async ({ browser }) => {
      const { context, page } = await newPage(browser, { width, height: 900 });
      await installFixtures(page);
      const attempt = {
        number: 1, target: 'agent-pan-1', commit: OLD, evaluationId: 'old', scenarioDigest: 'sha256:a', sentBy: 'conv-lead', createdAt: new Date(NOW).toISOString(),
        observations: [{ name: 'runs', expected: '1 run(s), 0 rejected', actual: '3 run(s), 0 rejected', passed: false }],
        delivery: { state: 'delivered', reason: null }, answers: [{ seq: 1, status: 'done', commit: HEAD, at: new Date(NOW).toISOString() }],
      };
      const criteria = CRITERIA.map((c) => (c.status === 'failed' ? { ...c, followUps: [attempt] } : c));
      await stubAcceptance(page, (route) => route.fulfill({ json: projectBody(readyView(criteria)) }));
      const owner = { id: 'agent-pan-1', kind: 'work', state: 'on-hold', detail: 'agent-pan-1 is on hold: paused by the operator.', running: false };
      const reviewer = { id: 'agent-pan-1-review-with-a-long-name', kind: 'other', state: 'ready', detail: 'It is running.', running: true };
      const posts: unknown[] = [];
      await page.route(FOLLOW_UP_ROUTE, async (route) => {
        if (route.request().method() === 'POST') {
          posts.push(route.request().postDataJSON());
          await route.fulfill({ json: { status: 'sent', followUp: { record: { number: 2, target: reviewer.id }, outcome: { state: 'delivered', reason: null }, answers: [] } } });
          return;
        }
        const chosen = new URL(route.request().url()).searchParams.get('target') === reviewer.id;
        await route.fulfill({ json: {
          owner, ownerState: 'on-hold', candidates: [owner], alternatives: [reviewer], target: chosen ? reviewer : owner,
          message: `ACCEPTANCE FOLLOW-UP 2 for PAN-1\nResult: 11111111-1111-4111-8111-111111111111 at commit ${HEAD}`,
          series: [{ record: { number: 1, target: 'agent-pan-1' }, outcome: { state: 'delivered', reason: null }, answers: [{ seq: 1, status: 'done', body: 'Fixed.' }] }],
          refusal: chosen ? null : { reason: 'on-hold', detail: owner.detail },
        } });
      });

      await page.goto(`${dashboard.baseUrl}${DEEP_LINK}`);
      const panel = page.getByTestId('issue-changes-acceptance');
      await expect(panel.getByTestId('acceptance-send-back')).toBeVisible({ timeout: 30_000 });
      await expect(panel.getByTestId('acceptance-send-back')).toHaveText('Send again');

      const tabTo = async (matches: () => Promise<boolean>) => {
        for (let i = 0; i < 25 && !(await matches()); i++) await page.keyboard.press('Tab');
        expect(await matches()).toBe(true);
      };
      const focused = (selector: string) => () => page.evaluate((s) => document.activeElement?.matches(s) === true, selector);
      await panel.getByTestId('acceptance-toggle').focus();
      await tabTo(focused('[data-testid="acceptance-send-back"]'));
      await page.keyboard.press('Enter');
      const preview = panel.getByTestId('acceptance-follow-up-preview');
      await expect(preview).toContainText('No message can go to the responsible agent: agent-pan-1 is on hold: paused by the operator.');
      const send = panel.getByTestId('acceptance-follow-up-send');
      await expect(send).toHaveAttribute('aria-disabled', 'true');

      await tabTo(focused('input[type="radio"]'));
      await page.keyboard.press('Space');
      await expect(send).toHaveAttribute('aria-disabled', 'false');
      const fits = () => panel.evaluate((el) => el.scrollWidth <= el.clientWidth);
      expect(await fits()).toBe(true);
      await test.info().attach(`follow-up-${width}`, { body: await panel.screenshot(), contentType: 'image/png' });

      expect(posts).toEqual([]);
      await tabTo(focused('[data-testid="acceptance-follow-up-send"]'));
      await page.keyboard.press('Enter');
      await expect(panel.getByTestId('acceptance-follow-up-state')).toHaveText(`Follow-up 2 to ${reviewer.id}: delivered.`);
      expect(posts).toEqual([{ target: reviewer.id, after: 1 }]);
      await expect(panel.getByTestId('acceptance-send-back')).toBeFocused();
      expect(await fits()).toBe(true);
      await closeContextQuietly(context);
    });
  }

  test('loading, empty and denied states', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let mode: 'delayed' | 'denied' = 'delayed';
    await stubAcceptance(page, async (route) => {
      if (mode === 'delayed') {
        // Held, then answered with an empty view: loading first, then empty.
        await held;
        await route.fulfill({ json: projectBody(readyView([])) });
      } else {
        await route.fulfill({ status: 403, json: { error: 'insufficient_scope' } });
      }
    });

    await page.goto(`${dashboard.baseUrl}${DEEP_LINK}`);
    await expect(page.getByTestId('acceptance-loading')).toBeVisible({ timeout: 30_000 });
    release();
    await expect(page.getByTestId('acceptance-empty')).toBeVisible();

    mode = 'denied';
    await page.reload();
    await expect(page.getByTestId('acceptance-denied')).toBeVisible({ timeout: 30_000 });
    await closeContextQuietly(context);
  });

  test('the real read route answers the page session with JSON', async ({ browser }) => {
    const { context, page } = await newPage(browser);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/work/board`);
    await expect(page.locator('[data-testid^="kanban-column-"]').first()).toBeVisible({ timeout: 30_000 });

    // Unstubbed: the isolated home registers no project, so a wired, authorized route answers 404 unknown-project.
    const answer = await page.evaluate(async () => {
      const response = await fetch('/api/projects/no-such-project/acceptance');
      return { status: response.status, body: await response.json().catch(() => null) };
    });
    expect(answer).toEqual({ status: 404, body: { error: 'unknown-project' } });
    await closeContextQuietly(context);
  });
});
