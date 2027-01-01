// playwright-ci: exclude needs the built dashboard (`npm run build`), as the other isolated-dashboard specs do
/**
 * PAN-8213: one bot becomes the only writer at a vendor on the real Agents page of an isolated dashboard, a change that somebody
 * asked for waits because that bot is paused, and the operator decides, at desktop and phone width. The vendor is made up and
 * one bot is paused and the other is for no project, so nothing is called and no agent starts. Only the offline state is stubbed.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fetchForRoute } from './fixtures/route-teardown.js';

let dashboard: IsolatedDashboard;
/** Built at run time: a literal would look like a leaked key to a push scan. */
const key = (name: string): string => ['key', name, 'x1'.repeat(12)].join('-');

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), 'pan-8213-uat-'));
  const http = (name: string, account: string) => ({ [name]: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: `Bearer ${key(account)}` } } });
  const path = join(home, 'shop');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { shop: { name: 'Shop', path, issue_prefix: 'SHOP', mcp_servers: [http('linear-desktop', 'desktop'), http('linear-phone', 'phone')] } } }));
  dashboard = await startIsolatedDashboard({ home });
  process.env['OVERDECK_HOME'] = home;
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  for (const [index, name] of ['Ops', 'Docs'].entries()) {
    const id = `mb_${String(index + 1).repeat(32)}`;
    insertManagedBot({
      id, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: name === 'Ops' ? ['shop'] : [], skills: [],
    }, { id: `create-bot-${name}`, fingerprint: name }, Date.now());
  }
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

/** Only an active bot can become an owner, and only a paused one starts no agent. */
async function setOps(action: 'pause' | 'resume'): Promise<void> {
  const { getManagedBot, setManagedBotState } = await import('../../../lib/overdeck/managed-bot-records.js');
  const id = `mb_${'1'.repeat(32)}`;
  const { status, revision } = getManagedBot(id)!;
  if ((status === 'paused') !== (action === 'pause')) setManagedBotState(id, revision, action, { id: `${action}-${revision}-ops`, fingerprint: action }, Date.now());
}

const open = (page: Page) => page.goto(`${dashboard.baseUrl}/agents?view=capabilities#vendor-owners`, { waitUntil: 'domcontentloaded' });
const area = (page: Page) => page.getByRole('region', { name: 'Who writes at a vendor' });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`choose an owner, decide about a change that waits, and end the rule with the keyboard (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await setOps('resume');
    await open(page);
    await expect(area(page)).toContainText('No vendor has an owner', { timeout: 15_000 });
    await area(page).getByRole('button', { name: 'Choose an owner' }).press('Enter');
    await expect(area(page).getByRole('combobox', { name: 'Vendor' })).toBeFocused();
    await area(page).getByLabel('Account or organization there').fill(name);
    await area(page).getByRole('combobox', { name: 'The one bot that writes there' }).selectOption({ label: 'Ops' });
    for (const other of ['desktop', 'phone']) if (other !== name) await area(page).getByRole('combobox', { name: new RegExp(`^linear-${other} in shop`) }).selectOption('other');
    await area(page).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('assign.png') });
    await noSideScroll(page);
    await area(page).getByLabel('Account or organization there').press('Enter');
    await expect(area(page).getByRole('list', { name: 'Owners' })).toContainText('Ops writes there, with one key.');
    expect(await page.content()).not.toContain(key(name));

    // The keys of the account, as after one was renewed at the vendor.
    const change = area(page).getByRole('button', { name: `Change the keys of Linear, account ${name}` });
    await change.press('Enter');
    const keys = area(page).getByRole('form', { name: `Change the keys of Linear, account ${name}` });
    await expect(keys.getByRole('combobox').first()).toBeFocused();
    for (const other of ['desktop', 'phone']) if (other !== name) await keys.getByRole('combobox', { name: new RegExp(`^linear-${other} in shop`) }).selectOption('other');
    await keys.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('keys.png') });
    await noSideScroll(page);
    await keys.getByRole('button', { name: 'Save the keys' }).press('Enter');
    await expect(area(page).getByRole('status')).toContainText(`The keys of ${name} at Linear are changed.`);
    await expect(change).toBeFocused();

    // Nobody works now. Somebody asks for a change, through the same door as `pan worker run --capability`.
    await setOps('pause');
    const token = readFileSync(join(dashboard.home, 'internal-token'), 'utf8').trim();
    const response = await fetch(`${dashboard.baseUrl}/api/workers`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': token, origin: dashboard.baseUrl },
      body: JSON.stringify({ issueId: 'SHOP-1', prompt: `Close the old ticket (${name}).`, capabilities: ['write:linear'], account: name }),
    });
    const asked = { status: response.status, body: await response.json() as object };
    expect(asked, JSON.stringify(asked)).toMatchObject({ status: 200 });
    const waiting = area(page).getByRole('list', { name: 'Changes that wait' });
    await expect(waiting).toContainText('Ops is paused.', { timeout: 30_000 });
    await expect(waiting).toContainText(`Close the old ticket (${name}).`);
    await area(page).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('waiting.png') });
    await noSideScroll(page);

    await waiting.getByRole('button', { name: 'Wait for Ops' }).press('Enter');
    await expect(waiting).toContainText('You said to wait.');
    await waiting.getByRole('button', { name: 'Choose another owner' }).press('Enter');
    await expect(waiting.getByRole('combobox', { name: 'New owner of the account' })).toBeFocused();
    await page.screenshot({ path: info.outputPath('reassign.png') });
    await waiting.getByRole('button', { name: 'Give it the account' }).press('Enter');
    await expect(area(page).getByRole('list', { name: 'Owners' })).toContainText('Docs writes there');
    await expect(waiting).toContainText('Docs does not work on this project.');
    await waiting.getByRole('button', { name: 'Cancel the change' }).press('Enter');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel the change' }).press('Enter');
    await expect(waiting).toBeHidden();

    await page.goto(`${dashboard.baseUrl}/agents?view=log`, { waitUntil: 'domcontentloaded' });
    const row = page.locator('[data-component="delegation-row"]', { hasText: `Close the old ticket (${name}).` });
    await row.getByRole('button', { expanded: false }).press('Enter', { timeout: 15_000 });
    await expect(row).toContainText('The operator chose another owner');
    await expect(row).toContainText('The operator canceled it');
    await expect(row).toContainText('owner Docs, revision 3');
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('log.png') });
    await noSideScroll(page);

    await open(page);
    await area(page).getByRole('button', { name: /^End the rule for Linear/ }).press('Enter', { timeout: 15_000 });
    await page.getByRole('alertdialog').getByRole('button', { name: 'End the rule' }).press('Enter');
    await expect(area(page)).toContainText('No vendor has an owner');
    await expect(page.getByRole('heading', { name: 'Who writes at a vendor' })).toBeFocused();
  });

  test(`offline says so, and tries again (${name})`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.route('**/api/agent-directory/vendors', (route) => route.abort());
    await open(page);
    await expect(area(page).getByRole('alert')).toContainText('The owners could not be loaded.', { timeout: 15_000 });
    await page.screenshot({ path: info.outputPath('offline.png') });
    await page.unroute('**/api/agent-directory/vendors');
    await area(page).getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(area(page)).toContainText('No vendor has an owner');
  });
}
