/**
 * PAN-7440: what the first page asks the server for, with an empty profile. No small
 * status asks its own route when a bundle already carries the answer, and the
 * model pickers share one request per list.
 *
 * Runs against an isolated dashboard; `npm run build` first. It prints the number
 * of requests, so the ceiling can follow what CI measures.
 */
import { expect, test } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 900 } });

/** CI printed 37, and runs on a loaded machine gave up to 42, by what falls into the window. So 42 plus 2. */
const MOST_REQUESTS = 44;
const WINDOW_MS = 5_000;

/**
 * The routes whose answers come in `GET /api/page-status?small=1` or `GET /api/needs-you/feeds`.
 * `/api/notifications/pause` is in the first one too, but it has a store of its own and may be asked.
 */
const IN_A_BUNDLE = [
  '/api/disk-alert', '/api/tts/control', '/api/plan-usage/accounts/stranded', '/api/deacon/pause', '/api/linear-mcp-auth',
  '/api/settings/codex-auth', '/api/deft/issues', '/api/cliproxy/status', '/api/sync-status', '/api/tracker-status',
  '/api/harness-auto-update', '/api/deploy/staleness', '/api/network/status',
  '/api/conversations/pending-input', '/api/agent-requests', '/api/questions', '/api/mcp-oauth/approvals', '/api/connectors/access-requests',
  '/api/connectors/notices', '/api/budgets/holds', '/api/usage-limit-hold', '/api/backend-restart-recovery', '/api/fleet/needs-you',
];
const MODEL_LISTS = ['/api/settings/available-models', '/api/settings/openrouter/models', '/api/settings/harness-policy'];

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

test('the first page asks for each small status and each model list once', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (request) => {
    const { origin, pathname, search } = new URL(request.url());
    if (origin === dashboard.baseUrl && pathname.startsWith('/api/')) asked.push(`${request.method()} ${pathname}${pathname === '/api/page-status' ? search : ''}`);
  });
  await page.goto(`${dashboard.baseUrl}/`, { waitUntil: 'commit' });
  await page.waitForTimeout(WINDOW_MS); // wall-clock-ok: the window of the upper limits, which a slow machine cannot break
  const inWindow = [...asked];

  const count = (path: string, entries = asked) => entries.filter((entry) => entry === `GET ${path}`).length;
  console.log(`[pan-7440] ${inWindow.length} API requests in the first ${WINDOW_MS / 1000} s:\n${[...new Set(inWindow)].sort().map((entry) => `  ${inWindow.filter((other) => other === entry).length} ${entry}`).join('\n')}`);

  // The limits hold for the window: what must not be asked, or not more often.
  // Without a session cookie the first read gets 401 and is sent once more after the mint,
  // unless the session was there before the server judged it.
  expect(count('/api/page-status?small=1', inWindow)).toBeLessThanOrEqual(2);
  expect(IN_A_BUNDLE.filter((path) => count(path, inWindow) > 0)).toEqual([]);
  expect(inWindow.length).toBeLessThanOrEqual(MOST_REQUESTS);

  // What must be asked is waited for (#7508): the policy follows the answer of the model list, and a
  // new server on a loaded machine takes 5 s or more for that.
  const mustBeAsked = ['/api/page-status?small=1', '/api/needs-you/feeds', ...MODEL_LISTS];
  await expect.poll(() => mustBeAsked.filter((path) => count(path) === 0), { timeout: 30_000 }).toEqual([]);
  expect(Object.fromEntries(MODEL_LISTS.map((path) => [path, count(path)]))).toEqual(Object.fromEntries(MODEL_LISTS.map((path) => [path, 1])));
});
