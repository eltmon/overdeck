/**
 * PAN-7797: from an agent's sign-in in "Needs you" to the page in Overdeck's browser, on the desktop in
 * Simple mode and on the phone, and back when the sign-in is over.
 *
 * On CI the page comes from an isolated dashboard (`npm run build` first). With `PAN_7797_BASE_URL` set,
 * it comes from that address instead, for example a Vite dev server. The requests, the tab and its stream
 * are faked, so no agent, no site and no browser host takes part.
 */
import { test, expect, type Browser, type Page, type WebSocketRoute } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
test.describe.configure({ mode: 'parallel' });

const TITLE = 'Sign in to Slack for PAN-6604';
const NOTICE = "This is Overdeck's browser. A sign-in in your own Chrome does not reach the agent.";
const PHONE = { width: 390, height: 844 };

const REQUEST = {
  id: '0123456789abcdef0123456789abcdef', kind: 'sign-in', agentId: 'agent-pan-6604', agentKind: 'agent', issueId: 'PAN-6604',
  label: 'agent-pan-6604 · PAN-6604', name: 'Slack', prompt: 'To create the Slack app', tabId: 'tab-slack',
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(), expiresAt: new Date(Date.now() + 86_000_000).toISOString(),
};
const TAB = {
  tabId: 'tab-slack', owner: { kind: 'issue', issueId: 'PAN-6604' }, profileId: 'default', executionHost: { kind: 'local' },
  navStatus: { _tag: 'Success', url: 'https://slack.example/signin', title: 'Sign in | Slack' }, lifecycle: { _tag: 'Live' },
  canGoBack: false, canGoForward: false, viewport: { width: 1280, height: 800 }, hidden: false, agent: null,
  createdAt: REQUEST.createdAt, updatedAt: REQUEST.createdAt,
};

let baseUrl = process.env.PAN_7797_BASE_URL ?? '';
let dashboard: IsolatedDashboard | null = null;

test.beforeAll(async () => {
  if (process.env.PAN_7797_BASE_URL) return;
  dashboard = await startIsolatedDashboard();
  baseUrl = dashboard.baseUrl;
});
test.afterAll(async () => { await dashboard?.stop(); });

/** What the faked dashboard holds, and what the page told it. */
interface Server { pending: boolean; answers: unknown[]; inputs: string[] }

async function open(browser: Browser, route: string, phone: boolean): Promise<{ page: Page; server: Server }> {
  const server: Server = { pending: true, answers: [], inputs: [] };
  const context = await browser.newContext(phone
    ? { viewport: PHONE, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
    : { viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'simple');
    localStorage.setItem('overdeck.ui.theme', 'light');
    // The phone app plays its logo over the page once per session.
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
  const site = await context.newPage();
  await site.setContent('<body style="margin:0;display:grid;place-items:center;height:100vh;font:20px sans-serif"><form style="display:grid;gap:12px;width:280px"><b>Sign in to Slack</b><input placeholder="name@example.com"><button>Continue</button></form>');
  const frame = await site.screenshot({ type: 'jpeg', quality: 70 });
  await site.close();

  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`page error on ${route}: ${error.stack ?? error.message}`));
  if (process.env.PAN_7797_BASE_URL) await page.route((url) => url.pathname.startsWith('/api/'), (r) => r.fulfill({ status: 404, json: { error: 'not mocked' } }));
  await pollNeedsYouRoutes(page);
  await page.route('**/api/dashboard/session', (r) => (process.env.PAN_7797_BASE_URL ? r.fulfill({ json: { csrfToken: 'csrf' } }) : r.fallback()));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/questions', (r) => r.fulfill({ json: { questions: [], endedIds: [] } }));
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{ key: 'overdeck', name: 'overdeck', path: '/repos/overdeck' }] }));
  await page.route('**/api/agent-requests', (r) => r.fulfill({ json: { requests: server.pending ? [REQUEST] : [] } }));
  await page.route(`**/api/agent-requests/${REQUEST.id}/sign-in`, (r) => {
    server.answers.push(r.request().postDataJSON());
    server.pending = false;
    return r.fulfill({ json: { requestId: REQUEST.id, status: 'done' } });
  });
  await page.route('**/api/browser/tabs/tab-slack', (r) => r.fulfill({ json: TAB }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.routeWebSocket(/\/ws\/browser/, (ws: WebSocketRoute) => {
    let generation = 0;
    const control = (controller: 'you' | 'unclaimed') =>
      ws.send(JSON.stringify({ type: 'control', canOperate: true, controller, agent: null, generation: ++generation, dialog: null }));
    ws.onMessage((message) => {
      const { type } = JSON.parse(String(message)) as { type: string };
      if (type === 'ack') return;
      server.inputs.push(type);
      if (type === 'takeControl') control('you');
    });
    control('unclaimed');
    ws.send(frame);
  });
  await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  return { page, server };
}

const entry = (page: Page) => page.locator('[data-needs-you-key*="sign-in:PAN-6604"]').first();
const screenOf = (page: Page) => page.getByRole('dialog', { name: TITLE });

async function expectScreen(page: Page, server: Server): Promise<void> {
  await expect(screenOf(page).getByRole('heading', { name: TITLE })).toBeVisible({ timeout: 30_000 });
  await expect(screenOf(page)).toContainText('To create the Slack app');
  await expect(screenOf(page)).toContainText(NOTICE);
  await expect(screenOf(page).getByRole('button', { name: 'Type on page' })).toBeEnabled();
  expect(server.inputs.filter((type) => type === 'takeControl')).toHaveLength(1);
}

test('Simple Home opens the sign-in page in control, and the entry goes when the sign-in is over', async ({ browser }, testInfo) => {
  const { page, server } = await open(browser, '/', false);
  await expect(entry(page)).toContainText(TITLE, { timeout: 30_000 });
  await page.screenshot({ path: testInfo.outputPath('home.png'), animations: 'disabled' });
  await entry(page).getByRole('button', { name: "Open in Overdeck's browser" }).click();
  await expectScreen(page, server);
  // The screen fills the window: nothing of the page below can be hit by mistake.
  expect(await screenOf(page).boundingBox()).toMatchObject({ x: 0, y: 0, width: 1440, height: 900 });
  await page.screenshot({ path: testInfo.outputPath('screen.png'), animations: 'disabled' });

  // Closing by hand keeps the request.
  await page.getByRole('button', { name: 'Close and sign in later' }).click();
  await expect(screenOf(page)).toHaveCount(0);
  await entry(page).getByRole('button', { name: "Open in Overdeck's browser" }).click();
  await expect(screenOf(page)).toBeVisible();

  // Overdeck notices the end by itself.
  server.pending = false;
  await expect(screenOf(page)).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText('Signed in. The agent goes on.')).toBeVisible();
  await expect(entry(page)).toHaveCount(0);
  expect(server.answers).toEqual([]);
  await page.context().close();
});

test('the phone opens the sign-in page full screen, keeps it through a reload, and Done ends it', async ({ browser }, testInfo) => {
  const { page, server } = await open(browser, '/m', true);
  // PAN-8051: the screen closes by `history.back()`, and the address follows only when the browser has walked back,
  // on a busy machine after the screen is gone. Back is late here, so that an address read once fails everywhere.
  await page.context().addInitScript(() => {
    const back = history.back.bind(history);
    history.back = () => { setTimeout(back, 500); }; // wall-clock-ok: the late address is what this run is about
  });
  // The script reaches the pages loaded after it.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(entry(page)).toContainText(TITLE, { timeout: 30_000 });
  const button = entry(page).getByRole('button', { name: "Open in Overdeck's browser" });
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: testInfo.outputPath('phone-list.png'), animations: 'disabled' });
  await button.tap();
  await expectScreen(page, server);
  await expect(page).toHaveURL(`${baseUrl}/m/browser?signIn=sign-in%3APAN-6604`);
  await expect(page.getByRole('navigation', { name: 'Phone sections' })).toHaveCount(0);

  server.inputs.length = 0;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expectScreen(page, server);
  for (const name of ['Done', 'Decline', 'Close and sign in later']) {
    expect((await page.getByRole('button', { name }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  const [decline, done] = [await page.getByRole('button', { name: 'Decline' }).boundingBox(), await page.getByRole('button', { name: 'Done' }).boundingBox()];
  expect(done!.y).toBe(decline!.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);
  await page.screenshot({ path: testInfo.outputPath('phone-screen.png'), animations: 'disabled' });

  await page.getByRole('button', { name: 'Done' }).tap();
  await expect(screenOf(page)).toHaveCount(0);
  expect(server.answers).toEqual([{ outcome: 'done' }]);
  // The screen loses its title first; the step back in the browser's history ends a moment later.
  await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe('/m');
  await expect(entry(page)).toHaveCount(0);
  await page.context().close();
});
