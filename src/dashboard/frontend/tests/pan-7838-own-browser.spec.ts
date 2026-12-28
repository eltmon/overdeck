/**
 * PAN-7838: a sign-in and a key page open in the person's own browser from "Needs you", on the desktop in
 * both modes and on the phone, beside a sign-in in Overdeck's browser.
 *
 * On CI the page comes from an isolated dashboard (`npm run build` first). With `PAN_7838_BASE_URL` set,
 * it comes from that address instead, for example a Vite dev server. The requests and the sites are faked.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
test.describe.configure({ mode: 'parallel' });

const PHONE = { width: 390, height: 844 };
const SIGN_IN_URL = 'https://api.slack.example/apps?team=T1';
const KEY_URL = 'https://api.slack.example/apps/A1/general';
const asker = {
  agentId: 'agent-pan-6604', agentKind: 'agent', issueId: 'PAN-6604', label: 'agent-pan-6604 · PAN-6604',
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(), expiresAt: new Date(Date.now() + 86_000_000).toISOString(),
};
const OWN = { ...asker, id: 'a'.repeat(32), kind: 'sign-in', name: 'Slack', prompt: 'To create the Slack app', url: SIGN_IN_URL };
const OVERDECK = { ...asker, id: 'b'.repeat(32), kind: 'sign-in', name: 'Grafana', prompt: 'To watch the board during the rollout', tabId: 'tab-grafana', why: 'The board stays open in my tab for the whole rollout.' };
const SECRET = { ...asker, id: 'c'.repeat(32), kind: 'secret', name: 'SLACK_SIGNING_SECRET', prompt: 'The signing secret of the new Slack app', url: KEY_URL };

let baseUrl = process.env.PAN_7838_BASE_URL ?? '';
let dashboard: IsolatedDashboard | null = null;

test.beforeAll(async () => {
  if (process.env.PAN_7838_BASE_URL) return;
  dashboard = await startIsolatedDashboard();
  baseUrl = dashboard.baseUrl;
});
test.afterAll(async () => { await dashboard?.stop(); });

async function open(browser: Browser, route: string, options: { phone?: boolean; mode?: 'simple' | 'advanced' } = {}): Promise<{ page: Page; answers: unknown[] }> {
  const answers: unknown[] = [];
  let requests: Array<{ id: string }> = [OWN, OVERDECK, SECRET];
  const context = await browser.newContext(options.phone
    ? { viewport: PHONE, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
    : { viewport: { width: 1440, height: 900 } });
  await context.addInitScript((mode) => {
    localStorage.setItem('overdeck:ui-mode', mode);
    localStorage.setItem('overdeck.ui.theme', 'light');
    // The phone app plays its logo over the page once per session.
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, options.mode ?? 'simple');
  await context.route('https://api.slack.example/**', (r) => r.fulfill({ contentType: 'text/html', body: '<title>Slack</title>Your apps' }));

  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`page error on ${route}: ${error.stack ?? error.message}`));
  if (process.env.PAN_7838_BASE_URL) await page.route((url) => url.pathname.startsWith('/api/'), (r) => r.fulfill({ status: 404, json: { error: 'not mocked' } }));
  await pollNeedsYouRoutes(page);
  await page.route('**/api/dashboard/session', (r) => (process.env.PAN_7838_BASE_URL ? r.fulfill({ json: { csrfToken: 'csrf' } }) : r.fallback()));
  await page.route('**/api/conversations/pending-input', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/questions', (r) => r.fulfill({ json: { questions: [], endedIds: [] } }));
  await page.route('**/api/registered-projects', (r) => r.fulfill({ json: [{ key: 'overdeck', name: 'overdeck', path: '/repos/overdeck' }] }));
  // Only a browser on the machine itself may type a secret. The isolated dashboard would say that of the phone too.
  await page.route('**/api/anywhere/status', (r) => r.fulfill({ json: { machine: { environmentId: 'env-1', label: 'desk' }, viewer: { kind: options.phone ? 'device' : 'root-session' } } }));
  await page.route('**/api/agent-requests', (r) => r.fulfill({ json: { requests } }));
  await page.route('**/api/agent-requests/*/sign-in', (r) => {
    const id = r.request().url().split('/').at(-2);
    answers.push([id, r.request().postDataJSON()]);
    requests = requests.filter((request) => request.id !== id);
    return r.fulfill({ json: { requestId: id, status: 'done' } });
  });
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
  return { page, answers };
}

const own = (page: Page) => page.locator('[data-needs-you-key*="own-sign-in:PAN-6604"]').first();
const inOverdeck = (page: Page) => page.locator('[data-needs-you-key*="decision:sign-in:PAN-6604"]').first();

/** The link opens the address in a new tab, and the dashboard stays where it is. */
async function expectNewTab(page: Page, press: () => Promise<void>, url: string): Promise<void> {
  const before = page.url();
  const [opened] = await Promise.all([page.context().waitForEvent('page'), press()]);
  await opened.waitForURL(url);
  expect(await opened.evaluate(() => window.opener)).toBeNull();
  await opened.close();
  expect(page.url()).toBe(before);
}

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode} Home opens the page in a new tab, and Done ends the sign-in`, async ({ browser }, testInfo) => {
    const { page, answers } = await open(browser, '/', { mode });
    await expect(own(page)).toContainText('Slack: To create the Slack app', { timeout: 30_000 });
    await expect(inOverdeck(page)).toContainText(`Why there: ${OVERDECK.why}`);
    await expect(inOverdeck(page).getByRole('button', { name: "Open in Overdeck's browser" })).toBeVisible();
    // The key: its page stands above the field.
    const keyLink = await page.locator(`a[href="${KEY_URL}"]`).first().boundingBox();
    const field = await page.getByLabel('Value for SLACK_SIGNING_SECRET').first().boundingBox();
    expect(keyLink!.y + keyLink!.height).toBeLessThanOrEqual(field!.y);
    await page.screenshot({ path: testInfo.outputPath(`home-${mode}.png`), animations: 'disabled' });

    await expectNewTab(page, () => own(page).getByRole('link', { name: 'Open api.slack.example' }).click(), SIGN_IN_URL);
    await own(page).getByRole('button', { name: 'Done' }).click();
    await expect(own(page)).toHaveCount(0);
    await expect(inOverdeck(page)).toBeVisible();
    expect(answers).toEqual([[OWN.id, { outcome: 'done' }]]);
    await page.context().close();
  });
}

test('the phone shows both sign-ins and the page of the key, with buttons a finger can hit', async ({ browser }, testInfo) => {
  const { page, answers } = await open(browser, '/m', { phone: true });
  await expect(own(page)).toContainText('Slack: To create the Slack app', { timeout: 30_000 });
  const link = own(page).getByRole('link', { name: 'Open api.slack.example' });
  for (const target of [link, own(page).getByRole('button', { name: 'Done' }), own(page).getByRole('button', { name: 'Decline' }), inOverdeck(page).getByRole('button', { name: "Open in Overdeck's browser" })]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  // The key: a phone cannot type it, and can still open its page.
  await expect(page.locator(`a[href="${KEY_URL}"]`).first()).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);
  await page.screenshot({ path: testInfo.outputPath('phone.png'), animations: 'disabled', fullPage: true });

  await expectNewTab(page, () => link.tap(), SIGN_IN_URL);
  await own(page).getByRole('button', { name: 'Decline' }).tap();
  await expect(own(page)).toHaveCount(0);
  expect(answers).toEqual([[OWN.id, { outcome: 'declined' }]]);
  await page.context().close();
});
