/**
 * PAN-7440, PAN-7515: what the first page asks the server for, with an empty profile. Each address is
 * asked once, at full speed and with late answers. No small status asks its own route when a bundle
 * already carries the answer, and no list asks for what it does not show.
 *
 * Each run has an isolated dashboard of its own, because only the first page of a server run meets a
 * server that has not looked at any answer yet; `npm run build` first. Both runs print what was asked,
 * so the ceiling can follow what CI measures.
 */
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(180_000);
test.use({ viewport: { width: 1440, height: 900 } });

/**
 * What CI printed for both runs of PAN-7515 (https://github.com/eltmon/overdeck/actions/runs/52058600361, shard 3/4):
 * 30 paths, and a second question to two of them (`TWO_QUESTIONS`). Above it, look for the address that is new.
 */
const MOST_REQUESTS = 32;
/** How long each request is held back in the slow run. */
const HELD_MS = 500;

/**
 * The routes whose answers come in `GET /api/page-status?small=1` or `GET /api/needs-you/feeds`.
 * `/api/notifications/pause` is in the first one too, but it has a store of its own and may be asked.
 */
const IN_A_BUNDLE = [
  '/api/disk-alert', '/api/tts/control', '/api/plan-usage/accounts/stranded', '/api/deacon/pause', '/api/linear-mcp-auth',
  '/api/settings/codex-auth', '/api/deft/issues', '/api/cliproxy/status', '/api/sync-status', '/api/tracker-status',
  '/api/harness-auto-update', '/api/deploy/staleness', '/api/network/status',
  '/api/conversations/pending-input', '/api/agent-requests', '/api/questions', '/api/mcp-oauth/approvals', '/api/connectors/access-requests',
  '/api/connectors/notices', '/api/anywhere/chat-places', '/api/budgets/holds', '/api/usage-limit-hold', '/api/connection-breaks', '/api/backend-restart-recovery', '/api/fleet/needs-you',
];
/** Without a project the page shows no issue, no star or last use (PAN-7679), no age (PAN-7680) and no news (PAN-7685). */
const NOT_SHOWN = ['/api/costs/by-issue', '/api/registered-projects/personal', '/api/registered-projects/freshness', '/api/registered-projects/news'];
/** The small answers must not wait for the large ones, and the list is asked for once the stream is live. */
const TWO_QUESTIONS = ['/api/page-status', '/api/needs-you/feeds'];
/** What the start always asks, some of it late: the model policy follows the model list, the last two follow the stream. */
const MUST_BE_ASKED = [
  '/api/page-status?small=1', '/api/needs-you/feeds', '/api/settings/available-models', '/api/settings/openrouter/models', '/api/settings/harness-policy',
  '/api/health', '/api/activity/feed',
];
/** The large answers that the server also watches. The slow run holds the stream back until the page has all of them. */
const LARGE = [
  '/api/issues/resource-allocated', '/api/registered-projects', '/api/machines', '/api/workspace-registry', '/api/conversations',
  '/api/github/app', '/api/settings/conversation-search/status', '/api/flywheel/status', '/api/system/health',
];
const MINT = '/api/dashboard/session';

interface Asked { method: string; path: string; search: string }

/** A new server says `measuring` for about 2 s, and a page asks it every second until it has measured. */
async function untilMeasured(baseUrl: string): Promise<void> {
  await expect.poll(async () => {
    const body = await (await fetch(`${baseUrl}/api/system/health`)).json() as { state?: string };
    return body.state ?? 'measuring';
  }, { timeout: 60_000 }).not.toBe('measuring');
}

/** Opens the page and answers with everything that it asked until its start was over. */
async function firstPage(page: Page, { baseUrl }: IsolatedDashboard, { slow }: { slow: boolean }): Promise<Asked[]> {
  const asked: Asked[] = [];
  const open = new Set<unknown>();
  const answered = new Set<string>();
  let hearsChanges = false;
  const apiPath = (url: string): URL | null => {
    const parsed = new URL(url);
    return parsed.origin === baseUrl && parsed.pathname.startsWith('/api/') ? parsed : null;
  };

  // Polls and fallbacks are not part of the start: a timer of 4 s or more takes 20 times as long. The pending-input
  // feed polls every 4 s until the feeds are pushed, so its limit is 4 s, not the 5 s of the other feeds.
  await page.addInitScript(() => {
    const { setTimeout: timeout, setInterval: interval } = window;
    const longer = (ms?: number) => (ms !== undefined && ms >= 4_000 ? ms * 20 : ms);
    window.setTimeout = ((run: TimerHandler, ms?: number, ...args: unknown[]) => timeout(run, longer(ms), ...args)) as typeof window.setTimeout;
    window.setInterval = ((run: TimerHandler, ms?: number, ...args: unknown[]) => interval(run, longer(ms), ...args)) as typeof window.setInterval;
  });
  page.on('request', (request) => {
    const url = apiPath(request.url());
    if (!url) return;
    asked.push({ method: request.method(), path: url.pathname, search: url.search });
    open.add(request);
  });
  page.on('requestfailed', (request) => { open.delete(request); });
  page.on('requestfinished', (request) => {
    open.delete(request);
    const url = apiPath(request.url());
    if (url) answered.add(url.pathname);
  });
  if (slow) {
    await page.route((url) => apiPath(url.href) !== null, async (route) => {
      // Without a session the page is refused and asks again, which is right, so the mint is not held.
      if (apiPath(route.request().url())?.pathname !== MINT) await new Promise((resolve) => { setTimeout(resolve, HELD_MS); }); // wall-clock-ok: the delay is what this run is about; nothing is asserted about its length
      await route.continue();
    });
  }
  await page.routeWebSocket(/\/ws\/rpc/, (socket) => {
    const waiting: Array<string | Buffer> = [];
    let server: ReturnType<typeof socket.connectToServer> | null = null;
    socket.onMessage((message) => {
      if (String(message).includes('pan.subscribePageStatus')) hearsChanges = true;
      if (server) server.send(message);
      else waiting.push(message);
    });
    const connect = () => {
      server = socket.connectToServer();
      for (const message of waiting.splice(0)) server.send(message);
    };
    if (!slow) connect();
    else void expect.poll(() => LARGE.filter((path) => !answered.has(path)), { timeout: 60_000 }).toEqual([]).then(connect, () => socket.close());
  });

  await page.goto(`${baseUrl}/`, { waitUntil: 'commit' });
  // The page subscribes after it has applied the full page status, which is where it reads an answer again.
  await expect.poll(() => ({
    hearsChanges,
    notAsked: MUST_BE_ASKED.filter((wanted) => !asked.some(({ path, search }) => wanted === path || wanted === path + search)),
    open: open.size,
  }), { timeout: 60_000 }).toEqual({ hearsChanges: true, notAsked: [], open: 0 });
  return [...asked];
}

/** How often each name occurs, for the names that occur more than `most` times. */
function moreThan(most: (name: string) => number, names: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of names) counts[name] = (counts[name] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).filter(([name, count]) => count > most(name)));
}

let dashboard: IsolatedDashboard | undefined;
test.beforeEach(async () => { dashboard = await startIsolatedDashboard(); });
test.afterEach(async () => { await dashboard?.stop(); dashboard = undefined; });

for (const [name, slow] of [['at full speed', false], ['with answers held back', true]] as const) {
  test(`the first page asks for each address once, ${name}`, async ({ page }) => {
    await untilMeasured(dashboard!.baseUrl);
    const everything = await firstPage(page, dashboard!, { slow });
    const lines = everything.map(({ method, path, search }) => `${method} ${path}${search}`);
    console.log(`[pan-7440] ${lines.length} API requests ${name}:\n${[...new Set(lines)].sort().map((line) => `  ${lines.filter((other) => other === line).length} ${line.slice(0, 100)}`).join('\n')}`);

    // The load of the machine that runs the test is news, and the page then reads the health again.
    const firstHealth = everything.findIndex(({ path }) => path === '/api/system/health');
    const asked = everything.filter(({ path }, index) => path !== '/api/system/health' || index === firstHealth);
    // A read with a revision follows an announcement: something changed.
    const unannounced = asked.filter(({ search }) => !new URLSearchParams(search).has('revision'));

    expect.soft(moreThan(() => 1, asked.map(({ method, path, search }) => `${method} ${path}${search}`)), 'the same question twice').toEqual({});
    expect.soft(moreThan((path) => (TWO_QUESTIONS.includes(path) ? 2 : 1), unannounced.map(({ path }) => path)), 'an address too often').toEqual({});
    expect.soft([...IN_A_BUNDLE, ...NOT_SHOWN].filter((path) => asked.some((one) => one.path === path)), 'asked for nothing').toEqual([]);
    expect(unannounced.length).toBeLessThanOrEqual(MOST_REQUESTS);
  });
}
