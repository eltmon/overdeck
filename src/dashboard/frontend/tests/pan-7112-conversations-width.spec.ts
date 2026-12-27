/**
 * PAN-7112 WI-2: Conversations fits its page in every panel state (FR-1), and its rows stay
 * readable and apart (FR-3).
 *
 * The page reads its data over `/ws/rpc`, so the socket is answered here as in
 * tests/fixtures/message-bars.ts. A value that does not decode shows an empty page with no error,
 * so every state asserts its rows before the sweep. `npm run build` first.
 */
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { PAGE_WIDTHS, SWEEP_VIEWPORT, setPageWidth, sweepPage } from './fixtures/page-sweep.js';
import { fetchForRoute } from './fixtures/route-teardown.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(180_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const WIDTHS = [...PAGE_WIDTHS, 960] as const;
const ISO = new Date().toISOString();
const LONG_MODEL = 'openrouter/some-provider/a-model-with-a-very-long-identifier-2026-12-01-preview';

const ROWS = Array.from({ length: 30 }, (_, i) => ({
  id: i + 1,
  source: i % 3 === 0 ? 'managed-archived' : 'discovered',
  discoveredId: i + 1,
  jsonlPath: `/home/someone/.claude/projects/-home-someone-Projects-overdeck/${i}.jsonl`,
  workspacePath: '/home/someone/Projects/overdeck/workspaces/feature-pan-7112',
  messageCount: 12_345 + i,
  firstTs: ISO,
  lastTs: i % 2 === 0 ? ISO : '2026-01-02T10:00:00.000Z',
  primaryModel: i % 5 === 0 ? LONG_MODEL : 'claude-opus-5-6',
  tokenInput: 1_234_567,
  tokenOutput: 234_567,
  estimatedCost: 1234.56,
  tags: ['frontend', 'bugfix'],
  summary: 'The session measured the page at six widths and listed every control that ended outside it.',
  enrichmentLevel: i % 4,
  enrichmentFailed: false,
  overdeckManaged: i % 2 === 0,
  panIssueId: i % 2 === 0 ? 'PAN-7112' : undefined,
  archivedAt: i % 3 === 0 ? ISO : undefined,
  conversationId: `conv-${i + 1}`,
  conversationTitle: `Session ${i + 1}: make the conversation list readable in a narrow page beside the panels`,
  harness: i % 2 === 0 ? 'codex' : 'claude-code',
}));

const bucket = (value: string, count: number) => ({ value, count });
const ANSWERS: Record<string, unknown> = {
  [WS_METHODS.getSnapshot]: { sequence: 1, agents: [], specialists: [], derivedIssueStates: [], backendPanes: [], issues: [], timestamp: ISO },
  [WS_METHODS.replayEvents]: [],
  [WS_METHODS.listSessionsFeed]: { rows: ROWS, nextCursor: null },
  [WS_METHODS.getSessionsFeedFacets]: {
    primaryModels: [bucket('claude-opus-5-6', 24), bucket(LONG_MODEL, 6)],
    tags: [bucket('frontend', 30), bucket('bugfix', 30)],
    tools: [bucket('Read', 30), bucket('mcp__overdeck__browser_screenshot', 12)],
    files: [bucket('src/dashboard/frontend/src/components/conversations/ConversationsPage.tsx', 9)],
    enrichmentLevels: [{ value: 0, count: 8 }, { value: 1, count: 8 }],
    timeBuckets: [bucket('24h', 15), bucket('older', 15)],
    costBuckets: [bucket('$1-10', 12), bucket('>$10', 18)],
    sources: [bucket('discovered', 20), bucket('managed-archived', 10)],
  },
  [WS_METHODS.getConversationStats]: { total: 48_213, enriched: 31_907, embedded: 20_411, managedCount: 17_350 },
  [WS_METHODS.getConversationCost]: { sessionCount: 48_213, totalCost: 45_678.9, totalTokensIn: 9_876_543, totalTokensOut: 1_234_567 },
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

const rows = (page: Page) => page.locator('[data-session-key]');
const detail = (page: Page) => page.getByTestId('session-detail-panel');

async function openSessions(page: Page, { filters = false, session = false } = {}): Promise<void> {
  await seedEmptySnapshot(page);
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  // Conversations is an experimental feature: with the setting off the app goes to Home.
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body } = fetched;
    await route.fulfill({ response, json: { ...body, experimental: { ...body.experimental, experimentalFeatures: true } } });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws: WebSocketRoute) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(raw.toString()) as unknown;
      for (const frame of (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>) {
        if (frame['_tag'] === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
        const value = ANSWERS[String(frame['tag'])];
        if (frame['_tag'] !== 'Request' || value === undefined) continue;
        ws.send(JSON.stringify({ _tag: 'Exit', requestId: String(frame['id']), exit: { _tag: 'Success', value } }));
      }
    });
  });
  await page.goto(`${dashboard.baseUrl}/sessions`);
  await setPageWidth(page, 1656);
  await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
  expect(await rows(page).count()).toBeGreaterThan(20);
  await expect(page.locator('main')).toContainText('48213 indexed');
  await expect(page.locator('main')).toContainText('$45,679 est. cost');

  if (filters) {
    await page.getByRole('button', { name: 'Filters' }).click();
    await expect(page.getByText('Workspace path')).toBeVisible();
    await expect(page.getByRole('button', { name: /mcp__overdeck__browser_screenshot/ })).toBeVisible();
  }
  if (session) {
    await page.locator('[data-session-key="discovered:2"]').click();
    await expect(detail(page)).toContainText('Session #2');
    await expect(detail(page).getByRole('button', { name: 'Open in Command Deck' })).toBeVisible();
  }
}

/** FR-3: titles too narrow to read, and rows that lie over the next one. Runs in the page. */
function rowProblems(): string[] {
  const found: string[] = [];
  const list = [...document.querySelectorAll<HTMLElement>('[data-session-key]')];
  if (list.length === 0) return ['no session rows'];
  for (const row of list) {
    const title = row.querySelector<HTMLElement>('[data-testid="session-title"]');
    if (!title) found.push(`${row.dataset.sessionKey} has no title`);
    else if (title.getBoundingClientRect().width < 75) found.push(`${row.dataset.sessionKey} title is ${title.getBoundingClientRect().width} px`);
    if (row.scrollHeight > row.clientHeight + 1) found.push(`${row.dataset.sessionKey} content is ${row.scrollHeight} px high in a ${row.clientHeight} px row`);
  }
  const boxes = list.map((row) => row.getBoundingClientRect()).sort((a, b) => a.top - b.top);
  for (let i = 1; i < boxes.length; i += 1) {
    if (boxes[i].top < boxes[i - 1].bottom - 0.5) found.push(`a row at ${boxes[i].top} px starts before the row above it ends at ${boxes[i - 1].bottom} px`);
  }
  return found;
}

for (const [name, state] of [
  ['the list', {}],
  ['Filters open', { filters: true }],
  ['a session open', { session: true }],
  ['Filters and a session open', { filters: true, session: true }],
] as const) {
  test(`fits the page and keeps its rows readable with ${name}`, async ({ page }) => {
    await openSessions(page, state);
    expect(await sweepPage(page, WIDTHS)).toEqual([]);
    for (const width of WIDTHS) {
      await setPageWidth(page, width);
      await expect.poll(() => page.evaluate(rowProblems), { message: `${width} px`, timeout: 5000 }).toEqual([]);
    }
  });
}

test('rows are two lines without a header below 900 px of list, and one line with it from 900 px', async ({ page }) => {
  await openSessions(page);
  const rowHeights = () => rows(page).evaluateAll((list) => [...new Set(list.map((row) => row.getBoundingClientRect().height))]);
  const listWidth = () => page.getByRole('table').evaluate((el) => el.clientWidth);
  const header = page.getByRole('table').getByText('Last Active');

  for (const [width, height] of [[1656, 36], [880, 54], [976, 36], [360, 54]] as const) {
    await setPageWidth(page, width);
    await expect.poll(rowHeights, { message: `${width} px` }).toEqual([height]);
    expect(await listWidth() < 900).toBe(height === 54);
    await expect(header).toHaveCount(height === 54 ? 0 : 1);
  }
});

test('an open session covers the list below 960 px and closes back to it; from 960 px both show', async ({ page }) => {
  await openSessions(page, { filters: true, session: true });
  const boxes = () => detail(page).evaluate((panel) => {
    const box = (el: Element) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); };
    return { panel: box(panel), body: box(panel.parentElement!), list: box(document.querySelector('[role="table"]')!) };
  });

  for (const width of [960, 1656]) {
    await setPageWidth(page, width);
    const { panel, list } = await boxes();
    expect(panel[0], `${width} px`).toBeGreaterThanOrEqual(list[2]);
    expect(panel[2] - panel[0]).toBeGreaterThanOrEqual(448);
  }
  for (const width of [959, 736, 360]) {
    await setPageWidth(page, width);
    const { panel, body } = await boxes();
    expect(panel, `${width} px`).toEqual(body);
  }
  await page.getByRole('button', { name: 'Close session detail' }).click();
  await expect(detail(page)).toHaveCount(0);
  await expect(rows(page).first()).toBeVisible();
  // The list, not a leftover panel, takes the click.
  await rows(page).first().click();
  await expect(detail(page)).toBeVisible();
});
