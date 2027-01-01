// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8206: a bot is published to outside callers on the real Agents page of an isolated dashboard, asked over A2A with a
 * credential of its own, and taken back, at desktop and phone width. The bot is paused, so no agent starts. Only the
 * offline state is stubbed.
 */
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

let dashboard: IsolatedDashboard;
test.beforeAll(async () => {
  test.setTimeout(180_000);
  dashboard = await startIsolatedDashboard();
  process.env['OVERDECK_HOME'] = dashboard.home;
});
test.afterAll(async () => {
  await (await import('../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  await dashboard?.stop();
});
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  await context.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const fetched = await fetchForRoute(route, (response) => response.json() as Promise<object>);
    if (!fetched) return;
    await route.fulfill({ response: fetched.response, json: { ...fetched.body, experimental: { experimentalFeatures: true } } });
  });
});
test.afterEach(async ({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }));

const open = (page: Page) => page.goto(`${dashboard.baseUrl}/agents?view=capabilities#served-agents`, { waitUntil: 'domcontentloaded' });
const area = (page: Page) => page.getByRole('region', { name: 'Served to outside callers' });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
/** A bot of this computer that is paused. */
async function seed(name: string): Promise<void> {
  const { insertManagedBot, setManagedBotState } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const id = `mb_${Buffer.from(name.padEnd(16, '-')).toString('hex').slice(0, 32)}`;
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  insertManagedBot({
    id, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: `tester-${name}`, name: `Tester ${name}`, purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
  }, { id: `create-bot-${name}`, fingerprint: name }, Date.now());
  setManagedBotState(id, 1, 'pause', { id: `pause-bot-${name}`, fingerprint: name }, Date.now());
}

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`publish, let one caller ask, revoke and unpublish with the keyboard (${name})`, async ({ page, request }, info) => {
    await page.setViewportSize(size);
    await open(page);
    await expect(area(page)).toContainText('Nothing is published.', { timeout: 15_000 });
    await expect(area(page)).toContainText('This links no computer');
    await area(page).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('empty.png') });

    await seed(name);
    await page.reload();
    await area(page).getByRole('button', { name: 'Publish a bot' }).press('Enter', { timeout: 15_000 });
    // The bot of the other width may be there too.
    await area(page).getByRole('combobox', { name: 'Bot' }).selectOption({ label: `Tester ${name}` });
    await expect(area(page).getByRole('combobox', { name: 'Bot' })).toBeFocused();
    await area(page).getByLabel('Description on its card').fill('Tests phone apps.');
    await area(page).getByLabel('Also the internet').check();
    await expect(area(page).getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
    await page.screenshot({ path: info.outputPath('publish.png') });
    await noSideScroll(page);
    await area(page).getByLabel('Programs on this computer').check();
    await area(page).getByLabel('Description on its card').press('Enter');
    await expect(area(page)).toContainText('Unavailable. The bot is paused.');

    await area(page).getByRole('button', { name: 'Add a caller' }).press('Enter');
    await expect(area(page).getByLabel('Who is it')).toBeFocused();
    await area(page).getByLabel('Who is it').fill('Build server');
    await page.keyboard.press('Enter');
    const field = area(page).getByRole('textbox', { name: 'Credential' });
    await expect(field).toBeFocused();
    const token = await field.inputValue();
    await noSideScroll(page);
    await area(page).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('credential.png'), mask: [field] });
    expect(page.url()).not.toContain(token);
    await area(page).getByRole('button', { name: 'Done' }).press('Enter');
    await expect(area(page).getByRole('button', { name: 'Add a caller' })).toBeFocused();
    expect(await page.content()).not.toContain(token);

    // The caller needs nothing of the dashboard, and reaches nothing of it.
    const endpoint = (await area(page).getByText(/\/a2a\/[0-9a-f]{32}$/).textContent())!;
    expect((await request.get(`${endpoint}/.well-known/agent-card.json`)).status()).toBe(200);
    const ask = (credential: string) => request.post(endpoint, {
      headers: { authorization: `Bearer ${credential}`, 'a2a-version': '1.0' },
      data: { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'one', role: 'ROLE_USER', parts: [{ text: 'Hello' }] } } },
    });
    expect((await (await ask(token)).json() as { error: { code: number } }).error.code).toBe(-32050);
    await page.reload();
    await expect(area(page).getByRole('list', { name: /^Callers of/ })).toContainText('last access');
    await page.screenshot({ path: info.outputPath('callers.png') });

    await area(page).getByRole('button', { name: 'Revoke Build server' }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).press('Enter');
    await expect(area(page)).toContainText('Nobody may ask it yet.');
    expect((await ask(token)).status()).toBe(401);
    await area(page).getByRole('button', { name: 'Unpublish' }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Unpublish' }).press('Enter');
    await expect(area(page)).toContainText('Nothing is published.');
    expect((await request.get(`${endpoint}/.well-known/agent-card.json`)).status()).toBe(404);
  });

  test(`offline says so, and tries again (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.route('**/api/agent-directory/serving', (route) => route.abort());
    await open(page);
    await expect(area(page).getByRole('alert')).toContainText('The published bots could not be loaded.', { timeout: 15_000 });
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/agent-directory/serving');
    await area(page).getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(area(page)).toContainText('Nothing is published.');
  });
}
