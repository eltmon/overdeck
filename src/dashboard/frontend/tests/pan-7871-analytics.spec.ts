/**
 * PAN-7871: Work → Analytics in a real browser: every card and row opens what
 * it names, long titles stay inside their rows, and an ended agent's session
 * opens in the drawer.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's dashboard) and in its own browser contexts. `npm run build`
 * first: the fixture serves the built frontend from `dist`. The routes are
 * stubbed, so these checks prove rendering and navigation over fixture data.
 *
 * `PAN_7871_SHOTS=before|after` also writes the pictures
 * `docs/design/pan-7871/<value>-{light,dark,phone}.png`.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { test, expect, type Browser, type Page } from '@playwright/test';
import type { AgentDirectoryResponse, DashboardSnapshot, DirectoryEntry } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

const SHOTS = process.env['PAN_7871_SHOTS'];
const SHOTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/design/pan-7871');
const TIME_ZONE = 'America/New_York';
const NOW = Date.parse('2026-12-28T20:00:00.000Z');
const DAY_START = '2026-12-28T05:00:00.000Z';
const ANALYTICS = '/work/analytics?project=overdeck';
const LONG_TITLE = 'Analytics: every row and card opens what it names, with the titles of the issues, '
  + 'and a long title is cut with an ellipsis so that the amount stays inside';

const ISSUES: Record<string, string> = {
  'PAN-7871': LONG_TITLE,
  'PAN-7682': 'Restore the last tab after a restart',
  'PAN-7850': 'A second dashboard keeps to its own projects',
};

function buildSnapshot(): DashboardSnapshot {
  const at = new Date(NOW).toISOString();
  return {
    sequence: 1,
    timestamp: at,
    specialists: [],
    backendPanes: [],
    derivedIssueStates: [{ issueId: 'PAN-7850', state: 'working', attention: 'stuck' }],
    issues: Object.entries(ISSUES).map(([id, title]) => ({
      id, identifier: id, title, status: 'In Progress', state: 'in_progress', priority: 3,
      labels: [], url: `https://example.com/${id}`, createdAt: at, updatedAt: at,
    })),
    agents: [],
  } as unknown as DashboardSnapshot;
}

function live(id: string, issueId: string, state: DirectoryEntry['state']): DirectoryEntry {
  return {
    id, kind: 'agent', label: `work · ${issueId}`, location: 'local', projectKey: 'overdeck', issueId,
    issueTitle: ISSUES[issueId] ?? null, parentId: null, role: 'work', harness: 'claude-code', model: 'claude-opus-5',
    state, startedAt: new Date(NOW - 7_200_000).toISOString(), lastActivityAt: new Date(NOW).toISOString(), costUsd: null,
    source: 'overdeck', transcript: null,
  };
}

const DIRECTORY: AgentDirectoryResponse = {
  generatedAt: new Date(NOW).toISOString(), windowHours: 0, scope: 'live',
  entries: [live('agent-pan-7871', 'PAN-7871', 'working'), live('agent-pan-7850', 'PAN-7850', 'idle')],
};

const CONVERSATION = { name: '20261228-0412', title: 'Which agents are slow today, and why' };
const TOP_AGENTS = [
  { agentId: 'agent-pan-7871', cost: 214.4, kind: 'agent', issueId: 'PAN-7871', bucket: null, conversation: null },
  { agentId: CONVERSATION.name, cost: 98.12, kind: 'conversation', issueId: null, bucket: 'CONVERSATIONS', conversation: CONVERSATION },
  { agentId: 'planning-pan-7682', cost: 41.03, kind: 'agent', issueId: 'PAN-7682', bucket: null, conversation: null },
  { agentId: 'agent-pan-7850-review-security', cost: 12.5, kind: 'agent', issueId: 'PAN-7850', bucket: null, conversation: null },
  { agentId: '5f0c1d9e-0b57-4a35-9f43-2f7d0f0a6b11', cost: 3.2, kind: 'session', issueId: null, bucket: 'UNATTRIBUTED', conversation: null },
];
const TOP_ISSUES = [
  { issueId: 'PAN-7871', kind: 'issue', cost: 214.4 },
  { issueId: 'CONVERSATIONS', kind: 'bucket', cost: 98.12 },
  { issueId: 'PAN-7682', kind: 'issue', cost: 41.03 },
  { issueId: 'PAN-6001', kind: 'issue', cost: 18.7 },
  { issueId: 'PAN-7850', kind: 'issue', cost: 12.5 },
  { issueId: 'UNATTRIBUTED', kind: 'bucket', cost: 3.2 },
];
const DAILY_TOTAL = 1204.53;

/** The page before PAN-7871 also reads the summary, and rows without a kind. */
const SUMMARY = {
  today: { totalCost: DAILY_TOTAL, agentCount: 41, activeCount: 19, stuckCount: 3, warningCount: 0 },
  topSpenders: { agents: [], issues: [] },
};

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
    await route.fulfill({ response, json: { ...json, experimental: { ...json.experimental, experimentalFeatures: true } } });
  });
  await page.route('**/api/registered-projects', (route) =>
    route.fulfill({ json: [{ key: 'overdeck', name: 'Overdeck', path: '/srv/overdeck', linearTeam: 'PAN' }] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/agent-directory*', (route) => route.fulfill({ json: DIRECTORY }));
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: SUMMARY }));
  await page.route('**/api/metrics/role-context', (route) => route.fulfill({ json: { generatedAt: 'x', roles: [], advisor: [] } }));
  await page.route(/\/api\/metrics\/costs(\?.*)?$/, (route) => {
    const bucket = new URL(route.request().url()).searchParams.get('bucket');
    const day = { dayStart: DAY_START, timeZone: TIME_ZONE };
    if (!bucket) return route.fulfill({ json: { dailyTotal: DAILY_TOTAL, ...day, topAgents: TOP_AGENTS, topIssues: TOP_ISSUES } });
    const rows = TOP_AGENTS.filter((row) => row.bucket === bucket);
    return route.fulfill({ json: { bucket, cost: rows.reduce((sum, row) => sum + row.cost, 0), ...day, rows } });
  });
  await page.route(/\/api\/projects\/overdeck\/delivery-metrics(\?.*)?$/, (route) => route.fulfill({
    json: {
      status: 'ready', projectKey: 'overdeck', days: 30, startMs: NOW - 30 * 86_400_000, endMs: NOW, nowMs: NOW,
      captureStartedAt: NOW - 60 * 86_400_000, releaseVerification: false, truncated: false, unavailableSources: [], attempts: [],
    },
  }));
}

async function newPage(browser: Browser, width: number, height: number) {
  const context = await browser.newContext({ viewport: { width, height }, timezoneId: TIME_ZONE });
  const page = await context.newPage();
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  return { context, page };
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-7871 Analytics', () => {
  for (const [name, theme, width, height] of [
    ['light', 'light', 1440, 1200],
    ['dark', 'dark', 1440, 1200],
    ['phone', 'light', 390, 2200],
  ] as const) {
    test(`${name}: the amounts stay inside their rows`, async ({ browser }) => {
      const { context, page } = await newPage(browser, width, height);
      await installFixtures(page, theme);
      await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
      await expect(page.getByText('planning-pan-7682').first()).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('delivery-metrics-panel')).toBeVisible();
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS_DIR, `${SHOTS}-${name}.png`) });
      if (SHOTS !== 'before') {
        await expect(page.getByText(LONG_TITLE).first()).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        const outside = await page.locator('li > a').evaluateAll((rows) => rows.filter((row) => {
          const amount = row.lastElementChild!.getBoundingClientRect();
          return amount.width === 0 || amount.right > row.getBoundingClientRect().right || row.getBoundingClientRect().right > window.innerWidth;
        }).length);
        expect(outside).toBe(0);
      }
      await closeContextQuietly(context);
    });
  }

  test('a card opens its list, a bucket its rows, and closing the drawer returns to the row', async ({ browser }) => {
    const { context, page } = await newPage(browser, 1440, 1200);
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    const issues = page.getByTestId('analytics-top-issues');
    await expect(issues.getByText('PAN-7682')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('link', { name: /^Cost today/ })).toContainText('Since midnight');
    await expect(page.getByRole('link', { name: /^Stuck agents/ })).toContainText('1');

    // Enter opens the issue over Analytics; Escape gives the focus back to the row.
    const row = issues.locator('[data-issue-id="PAN-6001"]');
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('issue-drawer')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get('issue')).toBe('PAN-6001');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
    await expect(row).toBeFocused();

    await issues.getByRole('link', { name: /Conversations without an issue/ }).click();
    await expect(page.getByTestId('analytics-bucket').getByText(CONVERSATION.title)).toBeVisible();
    await page.getByRole('link', { name: 'All spend today' }).click();
    await expect(issues).toBeVisible();

    // The page leaves a Ctrl click to the browser. Playwright loses the new tab on a busy machine, also from a plain
    // link, so this reads the click itself, keeps the browser from opening the tab, and opens the address in its own.
    const live = page.getByRole('link', { name: /^Live agents/ });
    await page.evaluate(() => window.addEventListener('click', (event) => {
      document.body.dataset.ctrlClick = event.defaultPrevented ? 'taken by the page' : 'left to the browser';
      event.preventDefault();
    }, { once: true }));
    await live.click({ modifiers: ['Control'] });
    await expect(page.locator('body')).toHaveAttribute('data-ctrl-click', 'left to the browser');
    expect(new URL(page.url()).pathname).toBe('/work/analytics');
    const tab = await context.newPage();
    await tab.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
    await installFixtures(tab);
    await tab.goto(new URL((await live.getAttribute('href'))!, dashboard.baseUrl).href);
    await expect(tab.getByText('Only live agents.')).toBeVisible({ timeout: 15_000 });
    await tab.close();

    await page.getByRole('link', { name: /^Stuck agents/ }).click();
    await expect(page.getByText('Only stuck agents.')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-component="agents-live-row"]')).toHaveCount(1);
    await closeContextQuietly(context);
  });

  test('an ended planning agent opens its own session in the drawer', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: TIME_ZONE });
    const page = await context.newPage();
    // The live connection stays: only with a live snapshot does the drawer know that the agent has ended.
    await installFixtures(page);
    await page.route('**/api/issues/PAN-7682/conversations', (route) => route.fulfill({ json: { conversations: [] } }));
    await page.route(/\/api\/agents\/planning-pan-7682\/conversation(\?.*)?$/, (route) => route.fulfill({
      json: {
        messages: [{ id: 'm1', role: 'user', text: 'Plan the change that restores the last tab', createdAt: DAY_START, sequence: 1 }],
        workLog: [], streaming: false,
      },
    }));
    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    await page.getByTestId('analytics-top-agents').getByText('PAN-7682 · planning-pan-7682').click({ timeout: 30_000 });
    const drawer = page.getByTestId('issue-drawer');
    await expect(drawer.getByText('Plan the change that restores the last tab')).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams)).toMatchObject({ issue: 'PAN-7682', agent: 'planning-pan-7682', project: 'overdeck' });
    await test.info().attach('ended-agent', { body: await page.screenshot(), contentType: 'image/png' });
    await closeContextQuietly(context);
  });

  test('an archived conversation opens', async ({ browser }) => {
    const { context, page } = await newPage(browser, 1440, 1000);
    await installFixtures(page);
    // It is in no list; the page asks for it by name.
    await page.route(`**/api/conversations/${CONVERSATION.name}`, (route) => route.fulfill({
      json: {
        ...CONVERSATION, id: 412, tmuxSession: `conv-${CONVERSATION.name}`, status: 'ended', cwd: '/srv/overdeck', issueId: null,
        projectKey: 'overdeck', createdAt: DAY_START, endedAt: DAY_START, archivedAt: DAY_START, lastAttachedAt: null, sessionAlive: false,
        sessionFile: null, model: 'claude-opus-5', harness: 'claude-code',
      },
    }));
    await page.route(`**/api/conversations/${CONVERSATION.name}/messages*`, (route) => route.fulfill({
      json: {
        messages: [{ id: 'm1', role: 'user', text: 'Which agents are slow?', createdAt: DAY_START, sequence: 1 }],
        workLog: [], streaming: false,
      },
    }));
    await page.goto(`${dashboard.baseUrl}${ANALYTICS}`);
    await page.getByTestId('analytics-top-agents').getByRole('link', { name: new RegExp(CONVERSATION.title) }).click({ timeout: 30_000 });
    await expect(page.getByText('Which agents are slow?').first()).toBeVisible({ timeout: 30_000 });
    await test.info().attach('archived-conversation', { body: await page.screenshot(), contentType: 'image/png' });
    await closeContextQuietly(context);
  });
});
