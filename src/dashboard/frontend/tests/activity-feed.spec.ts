/**
 * PAN-6732 — the Activity feed at phone width and in the right-column drawer (FR-15).
 *
 * Every `/api` request and the `/ws/rpc` socket are answered here; no live server is read. By default
 * it runs against an isolated dashboard, which serves the built frontend: run `npm run build` first.
 * Against source, start Vite with a dead proxy target and name it:
 *
 *   VITE_PROXY_TARGET=http://127.0.0.1:9 npx vite --port 3932 --strictPort
 *   PAN_6732_BASE_URL=http://127.0.0.1:3932 npx playwright test tests/activity-feed.spec.ts
 *
 * PAN_6732_SHOTS=<dir> also writes the review screenshots there.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type BrowserContext, type Page, type Request } from '@playwright/test';
import type { DashboardSnapshot, FeedEntryRow, FeedIssueRow, FeedRow, FeedStage, IssueActivityResponse, IssueTimelineItem } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { isGet, nextLoadResponse, nextResponse } from './fixtures/next-response.js';

test.setTimeout(120_000);

const SHOTS = process.env['PAN_6732_SHOTS'];
const NOW = new Date('2026-12-18T19:16:00-05:00');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();

type Step = readonly [FeedStage, number];

function issue(issueId: string, title: string, summary: string, steps: readonly Step[], overrides: Partial<FeedIssueRow> = {}): FeedIssueRow {
  const [stage, minutes] = steps[steps.length - 1]!;
  return {
    kind: 'issue', key: `issue:${issueId}`, issueId, projectKey: issueId.startsWith('LEX') ? 'lexerra' : 'overdeck', title, summary, stage, at: at(minutes),
    trail: steps.map(([step, ago]) => ({ stage: step, at: at(ago) })), needsYou: false, prNumber: null, retry: null, link: null, ...overrides,
  };
}

function entry(id: string, minutes: number, message: string, overrides: Partial<FeedEntryRow> = {}): FeedEntryRow {
  return { kind: 'entry', key: `entry:${id}`, family: 'other', source: 'dashboard', level: 'info', message, details: null, at: at(minutes), since: at(minutes), needsYou: false, link: null, ...overrides };
}

const LONG_TITLE = "pan map generate: draft an architecture map from a project's packages, imports and message topics";

const ROWS: FeedRow[] = [
  issue('PAN-6712', LONG_TITLE, 'PAN-6658 (arch-map library) is not merged, so PAN-6712 cannot start. How should this proceed?', [['planned', 39], ['working', 5], ['needs-you', 4]], { needsYou: true }),
  entry('memory-governor:a', 4, 'Swap fell to 0.0 GiB at 7:12 PM. 12.2 GiB of memory is free now. Nothing has been stopped. Shedding ends when memory stalls clear or swap recovers to 16.0 GiB.', {
    family: 'memory', level: 'warn', needsYou: true, since: at(12), link: '/resources', details: 'MemAvailable 12.2 GiB\nSwapFree 0.0 GiB of 64.0 GiB\nPSI some avg10=18.4',
  }),
  issue('PAN-6703', 'Branch review view: open a base...head diff for a project branch without a conversation', 'The work agent could not start: automatic Docker stack rebuilds failed 3 times, so Overdeck stopped retrying.', [['planned', 39], ['could-not-start', 4]], { needsYou: true, retry: 'agent-start' }),
  issue('PAN-6652', 'pan project add fails on a git worktree: ENOTDIR mkdir .git/hooks, setup left half done', 'Verification passed on PR #6729.', [['planned', 103], ['working', 102], ['in-review', 1]]),
  ...([['PAN-6725', 'Architecture map view: build the approved dashboard view, click-through, entry points and viewUrl', 1], ['PAN-6733', 'Expired API key banner should link to the configuration setting for that key', 3], ['PAN-6730', 'pan conversations search --semantic crashes when the embedding API key has expired', 4], ['PAN-3771', 'Conversation search is silently empty end-to-end', 5], ['PAN-6731', 'Public MCP: every request becomes an Activity row, and a Claude client re-handshakes every ~20 s', 8], ['PAN-6720', 'Dashboard WsTransport: sleep/wake reconnect floods console and invalidates all query caches', 8]] as const)
    .map(([id, title, minutes]) => issue(id, title, 'Planning started.', [['planning', minutes]])),
  issue('PAN-6697', "No way to remove a project's secondary target, and stale targets aren't flagged", 'Checks failed on PR #6722 (test). The failure went back to the work agent.', [['planned', 101], ['working', 101], ['in-review', 57], ['approved', 39], ['fixing-checks', 3]]),
  issue('PAN-6649', 'Phone app: drop muted and paused notifications in the iOS Notification Service Extension', 'PR #6724 merged.', [['planned', 100], ['working', 99], ['in-review', 35], ['approved', 18], ['merged', 6]]),
  issue('PAN-6653', "Can't open files from a git worktree of a registered project", 'PR opened, review requested.', [['planned', 97], ['working', 96], ['in-review', 11]]),
  issue('PAN-6715', 'Commit trailer (Overdeck-Conversation) is added in every repo with no per-project opt-out', 'Work agent started.', [['planned', 45], ['working', 13]]),
  issue('PAN-6344', 'No-loss matrix scanner skips nested route modules (24 routes have no matrix row)', 'PR #6716 merged and the issue is closed.', [['approved', 126], ['merged', 110], ['closed', 86]]),
  issue('LEX-212', 'Strategic view: land word labels on the right of the board', 'Work agent started.', [['planned', 124], ['working', 96]]),
  ...[87, 123, 180, 216, 237].map((minutes, index) => entry(`dashboard-restart:${index}`, minutes, 'Dashboard restarted via pan reload by conversation 4354 ("Flywheel") (6.8s)', { family: 'restart', link: '/conv/4354' })),
  entry('harness-update:claude:1', 235, '[harness-auto-update] Claude Code: updated 2.1.352 -> 2.1.353. New launches use 2.1.353; running sessions keep 2.1.352 until they restart.', { family: 'harness-update' }),
  entry('mcp-grant', 251, 'MCP sign-in approved for "Claude". Authorized through the overdeck.ai relay.', { link: '/settings/anywhere' }),
];

const fact = (id: string, minutes: number, text: string, overrides: Partial<IssueTimelineItem> = {}): IssueTimelineItem =>
  ({ id, at: at(minutes), kind: 'stage', stage: null, text, details: null, level: 'info', source: null, link: null, ...overrides });

const TIMELINES: Record<string, IssueTimelineItem[]> = {
  'PAN-6697': [
    fact('1', 3, 'Checks failed on PR #6722 (test). The failure went back to the work agent.'),
    fact('2', 11, 'Verification passed.'),
    fact('3', 22, 'Review requested again on PR #6722.'),
    fact('4', 35, 'Sync with main: clean merge.', { kind: 'activity', source: 'cloister' }),
    fact('5', 39, 'Review approved.'),
    fact('6', 57, 'PR #6722 opened, review requested.'),
    fact('7', 101, 'Work agent started.'),
    fact('8', 101, 'Planning finished.'),
  ],
  // PAN-7867: a review of three days ago, kept after the event store dropped the rest.
  'PAN-6703': [
    fact('review-route:1:outcome', 3 * 1440 - 64, 'Full review: approved after 1 h 4 min. Cost: at least $1.34, and $2.10 covered by a subscription (no usage recorded for performance; 3 calls have no price). Reports missing: performance.', { kind: 'activity', source: 'review' }),
    fact('review-route:1', 3 * 1440, 'Review route: full, four reviewers (security, correctness, performance, requirements) and a synthesis, at 1a2b3c4d. Why: this mode was chosen for this run. Skipped: the combined reviewer. Policy 1. Plan items: outcome-and-reader, dashboard-history.', { kind: 'activity', source: 'review' }),
  ],
};

/** `GET /api/activity`: what Diagnostics shows and the feed leaves out. */
const LOG = ([
  [0, 'start-agent', 'error', 'start-agent.phase=stackHealthGate  PAN-6704  status=failure reason="stack rebuild failed"', 'PAN-6704'],
  [0, 'cloister', 'error', 'agent-spawn-stack-rebuild-failed: PAN-6704 (Pop-out diff: retries forever on a bad diff source…)', 'PAN-6704'],
  [1, 'complete-planning', 'info', 'complete-planning.phase=specWrite  PAN-6725  status=success', 'PAN-6725'],
  [1, 'cloister', 'info', 'PAN-6725: plan role already active; skipping lifecycle spawn', 'PAN-6725'],
  [2, 'cloister', 'warn', 'The memory governor entered critical memory shedding at 00:12 UTC when swap free fell to 0.0 GiB, under the 4.0 GiB swap runway threshold.', null],
  [3, 'start-agent', 'warn', 'start-agent.phase=guardrails  PAN-6712  status=deferred reason="memory below soft reserve"', 'PAN-6712'],
  [3, 'start-agent', 'info', 'start-agent.phase=guardrails  PAN-6712  status=start', 'PAN-6712'],
  [5, 'complete-planning', 'warn', 'complete-planning.phase=autoSpawn  PAN-6720  status=deferred', 'PAN-6720'],
  [6, 'cloister', 'info', 'stack-idle-stopped: PAN-6652 (pan project add fails on a git worktree…)', 'PAN-6652'],
  [6, 'ship', 'success', "Applied 'merged' label on GitHub #6649; Removed: in-review", 'PAN-6649'],
  [11, 'cloister', 'warn', 'Deacon closed 3 idle Herdr shell pane(s)', null],
] as const).map(([minutes, source, level, message, issueId], index) =>
  ({ id: `log-${index}`, timestamp: at(minutes), source, level, message, issueId, audience: 'diagnostic', details: null }));

const QUESTION_AGENT = {
  id: 'agent-pan-6712', issueId: 'PAN-6712', role: 'work', status: 'running', runtime: 'claude-code', model: 'claude-opus-5-5', startedAt: at(5),
  consecutiveFailures: 0, killCount: 0, pendingInputKinds: ['askUserQuestion'], pendingInputCount: 1,
  pendingAskUserQuestion: {
    toolUseId: 'toolu_6712', askedAt: at(4),
    questions: [{ question: 'PAN-6658 (arch-map library) is not merged, so PAN-6712 cannot start. How should this proceed?', header: 'Blocked', options: [{ label: 'Wait' }, { label: 'Start anyway' }] }],
  },
};

/** PAN-6848: the top bar counts these, so the feed has to list them. */
const FLYWHEEL = {
  lastTick: {
    tickNumber: 12, createdAt: at(6), needsYou: '',
    needsYouItems: [
      { text: 'PAN-6344 needs a decision: keep the nested route scanner in its own module, or fold it into the no-loss matrix test' },
      { text: 'Renew the Apple developer agreement <https://developer.apple.com/account>' },
    ],
  },
};

async function installFixtures(page: Page, { dark, sidebar }: { dark: boolean; sidebar: boolean }): Promise<void> {
  const snapshot = {
    sequence: 1, timestamp: NOW.toISOString(), specialists: [], backendPanes: [], derivedIssueStates: [{ issueId: 'PAN-6703', state: 'planned' }], agents: [QUESTION_AGENT],
    issues: [{ id: 'PAN-6703', identifier: 'PAN-6703', title: 'Branch review view', status: 'Todo', state: 'todo', hasPlan: true, hasTasks: true, priority: 3, labels: [], url: '', createdAt: at(500), updatedAt: at(5), project: { id: 'overdeck', name: 'overdeck' } }],
  } as unknown as DashboardSnapshot;
  await page.clock.install({ time: NOW });
  await page.addInitScript(({ data, timestamp, theme, open }) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data, timestamp }));
    localStorage.setItem('overdeck.ui.appearance', theme);
    localStorage.setItem('overdeck.ui.theme', theme);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', String(open));
  }, { data: snapshot, timestamp: NOW.toISOString(), theme: dark ? 'dark' : 'light', open: sidebar });

  await page.routeWebSocket(/\/ws\//, (ws) => ws.close());
  await page.route((url) => url.pathname.startsWith('/api/'), (route) => {
    const url = new URL(route.request().url());
    const history = /^\/api\/issues\/([^/]+)\/activity$/.exec(url.pathname);
    if (history) {
      const issueId = decodeURIComponent(history[1]!);
      const row = ROWS.find((candidate): candidate is FeedIssueRow => candidate.kind === 'issue' && candidate.issueId === issueId);
      const body: IssueActivityResponse = { issueId, title: row?.title ?? null, trail: row?.trail ?? [], items: TIMELINES[issueId] ?? [] };
      return route.fulfill({ json: body });
    }
    switch (url.pathname) {
      case '/api/activity/feed': return route.fulfill({ json: { rows: ROWS } });
      case '/api/activity': return route.fulfill({ json: LOG });
      case '/api/git-activity': return route.fulfill({ json: [] });
      case '/api/health': return route.fulfill({ json: { status: 'ok' } });
      case '/api/registered-projects': return route.fulfill({ json: [{ key: 'overdeck', name: 'overdeck', path: '/workspace/overdeck' }, { key: 'lexerra', name: 'lexerra', path: '/workspace/lexerra' }] });
      case '/api/conversations': return route.fulfill({ json: [{ id: 41, name: 'conv-41', title: 'Plan the release notes page', harness: 'codex', status: 'ended', createdAt: at(90), endedAt: at(16), lastAttachedAt: null, issueId: null, cwd: '/workspace/overdeck', projectKey: 'overdeck', messageCount: 24, sessionAlive: false }] });
      case '/api/session-trees': return route.fulfill({ json: { trees: [] } });
      case '/api/settings': return route.fulfill({ json: { ui: {}, models: {} } });
      case '/api/pipeline/membership': return route.fulfill({ json: {} });
      case '/api/flywheel/status': return route.fulfill({ json: FLYWHEEL });
      case '/api/orders': return route.fulfill({ json: { books: [] } });
      case '/api/conversations/pending-input': return route.fulfill({ json: [] });
      case '/api/agent-requests': return route.fulfill({ json: { requests: [{ id: 'req-1', kind: 'secret', agentId: 'agent-pan-6653', agentKind: 'agent', issueId: 'PAN-6653', label: 'PAN-6653', name: 'OPENAI_API_KEY', prompt: 'Needed to run the embeddings test', createdAt: at(2), expiresAt: at(-28) }] } });
      default: return route.fulfill({ status: 404, json: { error: 'not in this fixture' } });
    }
  });
}

let dashboard: IsolatedDashboard | undefined;
let baseUrl = process.env['PAN_6732_BASE_URL'] ?? '';

test.beforeAll(async () => {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  if (baseUrl) return;
  dashboard = await startIsolatedDashboard();
  baseUrl = dashboard.baseUrl;
});
test.afterAll(async () => { await dashboard?.stop(); });

/** Diagnostics' own read; EventRouter also reads /api/activity, without a limit (PAN-7031). */
const isActivityLog = (request: Request) => isGet('/api/activity')(request) && new URL(request.url()).searchParams.has('limit');

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function openPage(context: BrowserContext, route: string, options: { dark: boolean; sidebar: boolean }): Promise<Page> {
  const page = await context.newPage();
  await installFixtures(page, options);
  await page.goto(`${baseUrl}${route}`);
  return page;
}

/** Neither the page nor the container scrolls sideways, and nothing in it reaches past its right edge. */
async function expectNoHorizontalScroll(page: Page, container: string): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  const overflow = await page.locator(container).evaluate((root) => {
    const edge = root.getBoundingClientRect().right + 1;
    const past = [...root.querySelectorAll('*')].filter((node) => node.getBoundingClientRect().right > edge);
    return [...(root.scrollWidth > root.clientWidth ? [root] : []), ...past].map((node) => (node as HTMLElement).dataset['testid'] ?? node.getAttribute('class'));
  });
  expect(overflow).toEqual([]);
}

const badgeSitsOnTitleLine = (page: Page, scope: string) => page.locator(`${scope} [data-testid="feed-row-PAN-6652"]`).evaluate(async (row) => {
  await document.fonts.ready; // the title wraps by its web font (PAN-7031)
  const title = row.querySelector('[data-testid="feed-row-title"]')!.getBoundingClientRect();
  const badge = row.querySelector('[data-testid="feed-badge"]')!.getBoundingClientRect();
  const id = row.querySelector('button span span')!.getBoundingClientRect();
  return { badgeBesideId: badge.top < id.bottom && badge.bottom > id.top, titleLines: Math.round(title.height / 20), titleBelowId: title.top >= id.bottom - 4 };
});

test('a decision link lands on the Feed although Diagnostics is the stored view', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/New_York', locale: 'en-US' });
  try {
    const page = await openPage(context, '/', { dark: true, sidebar: false });
    await page.evaluate(() => localStorage.setItem('overdeck.ui.activityStream', 'normal'));
    await page.goto(`${baseUrl}/activity`);
    await expect(page.getByTestId('activity-stream-diagnostics')).toHaveAttribute('aria-pressed', 'true', { timeout: 60_000 });
    const agentRequests = nextLoadResponse(page, isGet('/api/agent-requests'));
    const flywheel = nextLoadResponse(page, isGet('/api/flywheel/status'));
    await page.goto(`${baseUrl}/activity?view=feed`);
    await expect(page.getByTestId('activity-stream-feed')).toHaveAttribute('aria-pressed', 'true', { timeout: 60_000 });
    await Promise.all([agentRequests, flywheel]);
    await expect(page.getByRole('region', { name: 'Needs you' })).toContainText('OPENAI_API_KEY');
    await expect(page.getByTestId('needs-you-flywheel-row')).toHaveCount(2);
    await expect(page.getByTestId('needs-you-flywheel-row').first().getByTestId('feed-row-title')).toHaveText('Flywheel request');
  } finally {
    await closeContextQuietly(context);
  }
});

for (const width of [1440, 390]) {
  test(`the Activity tab shows why a review route was chosen, with its date, at ${width} px (PAN-7867)`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, timezoneId: 'America/New_York', locale: 'en-US' });
    try {
      const page = await openPage(context, '/command-deck/overdeck/PAN-6703?tab=activity', { dark: false, sidebar: false });
      const panel = page.getByTestId('drawer-tab-panel-activity');
      for (const [item, date] of [[TIMELINES['PAN-6703']![0]!, 'Dec 15, 08:20 PM'], [TIMELINES['PAN-6703']![1]!, 'Dec 15, 07:16 PM']] as const) {
        const text = panel.getByText(item.text, { exact: true });
        await expect(text).toBeVisible({ timeout: 60_000 });
        // Readable in full: not cut off, and inside the page.
        expect(await text.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight && node.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
        await expect(text.locator('xpath=following-sibling::div')).toHaveText(date);
      }
      await expectNoHorizontalScroll(page, '[data-testid="drawer-tab-panel-activity"]');
      await shot(page, `issue-activity-${width}`);
    } finally {
      await closeContextQuietly(context);
    }
  });
}

for (const dark of [true, false]) {
  const theme = dark ? 'dark' : 'light';

  test(`no horizontal scroll at 390 px (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, timezoneId: 'America/New_York', locale: 'en-US' });
    try {
      const page = await openPage(context, '/activity', { dark, sidebar: false });
      await expect(page.getByTestId('feed-row-PAN-6652')).toBeVisible({ timeout: 60_000 });
      await expectNoHorizontalScroll(page, '[data-testid="activity-feed-tab"]');
      expect(await badgeSitsOnTitleLine(page, '[data-testid="activity-feed-tab"]')).toMatchObject({ badgeBesideId: true, titleLines: 2, titleBelowId: true });
      await shot(page, `phone-${theme}`);

      const row = page.getByTestId('feed-row-PAN-6697');
      const history = nextResponse(page, isGet('/api/issues/PAN-6697/activity'));
      await row.getByRole('button', { name: 'Show details of PAN-6697' }).click();
      await history;
      await expect(row.getByTestId('stage-trail')).toContainText('Fixing checks');
      await expectNoHorizontalScroll(page, '[data-testid="activity-feed-tab"]');
      await row.scrollIntoViewIfNeeded();
      await shot(page, `phone-expanded-${theme}`);

      const log = nextResponse(page, isActivityLog);
      await page.getByTestId('activity-stream-diagnostics').click();
      await log;
      await expect(page.getByText(/phase=stackHealthGate/).first()).toBeVisible();
      await expectNoHorizontalScroll(page, '[data-testid="activity-diagnostics"]');
      await shot(page, `phone-diagnostics-${theme}`);
    } finally {
      await closeContextQuietly(context);
    }
  });

  test(`the drawer uses the narrow layout at 1440 px (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2, timezoneId: 'America/New_York', locale: 'en-US' });
    try {
      const wide = await openPage(context, '/activity', { dark, sidebar: false });
      await expect(wide.getByTestId('feed-row-PAN-6652')).toBeVisible({ timeout: 60_000 });
      expect(await badgeSitsOnTitleLine(wide, '[data-testid="activity-feed-tab"]')).toMatchObject({ titleLines: 1, titleBelowId: false });
      await expectNoHorizontalScroll(wide, '[data-testid="activity-feed-tab"]');
      await shot(wide, `desktop-${theme}`);
      const row = wide.getByTestId('feed-row-PAN-6697');
      const history = nextResponse(wide, isGet('/api/issues/PAN-6697/activity'));
      await row.getByRole('button', { name: 'Show details of PAN-6697' }).click();
      await history;
      await expect(row.getByTestId('stage-trail')).toBeVisible();
      const group = wide.getByTestId('feed-group-row');
      await group.getByRole('button').first().click();
      await row.evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await shot(wide, `desktop-expanded-${theme}`);
      await wide.getByRole('region', { name: 'System' }).scrollIntoViewIfNeeded();
      await shot(wide, `desktop-system-${theme}`);
      const log = nextResponse(wide, isActivityLog);
      await wide.getByTestId('activity-stream-diagnostics').click();
      await log;
      await expect(wide.getByText(/phase=stackHealthGate/).first()).toBeVisible();
      await expectNoHorizontalScroll(wide, '[data-testid="activity-diagnostics"]');
      await shot(wide, `desktop-diagnostics-${theme}`);
      await wide.close();

      const page = await openPage(context, '/', { dark, sidebar: true });
      const column = page.getByTestId('right-column');
      await expect(column.getByTestId('feed-row-PAN-6652')).toBeVisible({ timeout: 60_000 });
      await expect(column).toHaveCSS('width', '320px');
      await expectNoHorizontalScroll(page, '[data-testid="right-column"] [data-testid="activity-feed"]');
      expect(await badgeSitsOnTitleLine(page, '[data-testid="right-column"]')).toMatchObject({ badgeBesideId: true, titleLines: 2, titleBelowId: true });
      await shot(page, `drawer-${theme}`);
    } finally {
      await closeContextQuietly(context);
    }
  });
}
