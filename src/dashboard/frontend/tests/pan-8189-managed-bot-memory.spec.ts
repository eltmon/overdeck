/**
 * PAN-8189 WI-3: the memory and tools of a managed bot at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway
 * `OVERDECK_HOME`. The connected account is an MCP server of this test on this computer. All data here is made up.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8189';
let dashboard: IsolatedDashboard | null = null;
let vendor: Server;
let secrets = '';
/** The credential the vendor takes now. */
let accepted = '';

test.setTimeout(180_000);
test.beforeAll(async () => {
  vendor = createServer(async (request, response) => {
    let text = '';
    for await (const part of request) text += String(part);
    if (request.headers.authorization !== `Bearer ${accepted}`) return void response.writeHead(401).end();
    if (request.method !== 'POST') return void response.writeHead(405).end();
    const { id, method, params } = JSON.parse(text);
    if (id === undefined) return void response.writeHead(202).end();
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'tracker', version: '1' } }
      : { tools: [
        { name: 'get_issue', description: `Read an issue. ${'Long'.repeat(40)}`, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        { name: 'close_issue', description: 'Close an issue', inputSchema: { type: 'object' } },
      ] };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
  dashboard = await startIsolatedDashboard();
  process.env['OVERDECK_HOME'] = dashboard.home;
  mkdirSync(SHOT_DIR, { recursive: true });
  const project = join(dashboard.home, 'sample');
  mkdirSync(project);
  secrets = join(dashboard.home, 'sample.env');
  writeFileSync(join(dashboard.home, 'projects.yaml'), JSON.stringify({ projects: { sample: {
    name: 'Sample', path: project, workspace: { env: { secrets_file: secrets } },
    mcp_servers: [{ tracker: { type: 'http', url: `http://127.0.0.1:${(vendor.address() as AddressInfo).port}/mcp`, headers: { Authorization: 'Bearer ${SAMPLE_TRACKER_KEY}' } } }, { local: { command: 'node' } }],
  } } }));
});
test.afterAll(async () => {
  await (await import('../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  await dashboard?.stop();
  vendor.closeAllConnections();
  await new Promise((resolve) => vendor.close(resolve));
  dashboard = null;
});

function setKey(key: string): void {
  accepted = key;
  writeFileSync(secrets, `SAMPLE_TRACKER_KEY=${key}\n`);
}

/** A bot of this computer, and a fact it suggests. */
async function seed(name: string): Promise<string> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { insertManagedBotSuggestion } = await import('../../../lib/overdeck/managed-bot-ability-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const slug = name.toLowerCase();
  const id = `mb_${Buffer.from(slug.padEnd(16, '-')).toString('hex').slice(0, 32)}`;
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  insertManagedBot({
    id, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: slug, name, purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: ['sample'], skills: ['not-installed'],
  }, { id: `create-bot-${slug}`, fingerprint: slug }, Date.now());
  insertManagedBotSuggestion({ botId: id, jobId: `mbj_${slug}`, kind: 'project', projectKey: 'sample', reader: null, text: 'Releases go out on Friday' }, { id: `suggest-${slug}`, fingerprint: slug }, Date.now());
  return id;
}

/** Enough notes for a long page, and a second suggestion later. */
async function seedLong(name: string): Promise<{ suggest: (text: string) => Promise<void> }> {
  const botId = await seed(name);
  const { insertManagedBotMemory } = await import('../../../lib/overdeck/managed-bot-memory-records.js');
  const { insertManagedBotSuggestion } = await import('../../../lib/overdeck/managed-bot-ability-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  const by = { principal: { kind: 'operator', id: `operator:${hostId}`, label: 'You' }, source: 'dashboard', mayWrite: () => true } as const;
  for (let at = 1; at <= 9; at += 1) {
    const text = `Fact ${at}\n${'A line about the project.\n'.repeat(6)}`.trim();
    await insertManagedBotMemory({ botId, kind: 'project', projectKey: 'sample', reader: null, hostId, hostIsLocal: true, text }, by, { id: `long-${botId}-${at}`, fingerprint: String(at) }, Date.now() + at);
  }
  return { suggest: async (text) => void insertManagedBotSuggestion({ botId, jobId: `mbj_${name}`, kind: 'project', projectKey: 'sample', reader: null, text }, { id: `later-${botId}-${text}`, fingerprint: text }, Date.now()) };
}

const top = async (locator: Locator): Promise<number> => Math.round((await locator.boundingBox())!.y);
/** Fails when the element moves at all while `change` happens. */
async function staysPut(locator: Locator, change: () => Promise<void>): Promise<void> {
  const before = await top(locator);
  await change();
  expect(Math.abs((await top(locator)) - before), String(locator)).toBeLessThanOrEqual(1);
}
/** How far the page is scrolled, whichever element scrolls. */
const scrolled = (page: Page): Promise<number> => page.getByTestId('bot-memory').evaluate((element) => {
  let sum = window.scrollY;
  for (let at = element.parentElement; at && at !== document.documentElement; at = at.parentElement) sum += at.scrollTop;
  return Math.round(sum);
});

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: instructions, notes, tools and what the bot is told at ${width} px`, async ({ browser }) => {
    setKey(`first-key-of-${name}-0815`);
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const answers: string[] = [];
    page.on('response', (response) => void (response.url().includes('/api/managed-bots') && response.text().then((text) => answers.push(text)).catch(() => undefined)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const press = (button: string | RegExp) => page.getByRole('button', { name: button }).press('Enter');
    const status = page.getByTestId('bot-memory').getByRole('status');
    const heading = page.getByRole('heading', { name: `${name}: memory and tools` });
    const told = page.getByRole('region', { name: 'Text for the bot' });
    await seed(name);

    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await press(`Memory and tools of ${name}`);
    await expect(heading).toBeFocused({ timeout: 30_000 });
    await expect(page.getByText('This bot has no instructions.')).toBeVisible();
    await expect(page.getByText('No notes yet.')).toBeVisible();
    await expect(page.getByText('This computer has no skill with this name.')).toBeVisible();
    await shot('empty');

    // Only with the keyboard: write, change, compare, restore.
    await press('Write instructions');
    await expect(page.getByRole('textbox', { name: 'Text' })).toBeFocused();
    await page.keyboard.type('Answer in one paragraph');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(status).toHaveText(`Saved. ${name} knows it in new chats.`);
    await expect(page.getByRole('button', { name: 'Edit: Answer in one paragraph' })).toBeFocused();
    await press('Edit: Answer in one paragraph');
    await page.getByRole('textbox', { name: 'Text' }).fill('Answer in one sentence');
    await press('Save');
    await press('History of: Answer in one sentence');
    await expect(page.getByRole('heading', { name: 'History' })).toBeFocused();
    await expect(page.getByRole('region', { name: 'Changes in version 2' })).toContainText('Answer in one paragraph');
    await shot('history');
    await press('Restore this version: 1');
    await expect(status).toHaveText('Version 1 is back, as a new version.');
    await expect(told).toContainText('Answer in one paragraph');

    // A suggestion counts for nothing before the yes.
    await expect(told).not.toContainText('Friday');
    await page.getByRole('combobox', { name: 'About' }).selectOption('sample');
    await press('Accept: Releases go out on Friday');
    await expect(told).toContainText('Releases go out on Friday');

    await press('Add a note');
    await page.getByRole('textbox', { name: 'Text' }).fill('The board meets in Lisbon');
    await press('Save');
    await expect(told).toContainText('Lisbon');
    await page.getByRole('combobox', { name: 'In a chat with' }).selectOption('others');
    await expect(told).toContainText('Friday');
    await expect(told).not.toContainText('Lisbon');
    await page.getByRole('combobox', { name: 'In a chat with' }).selectOption('me');

    await page.getByRole('searchbox', { name: 'Search' }).fill('lisbon');
    await expect(page.getByTestId('managed-bot-note')).toHaveCount(1);
    await press('Delete: The board meets in Lisbon');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).press('Enter');
    await expect(page.getByTestId('managed-bot-note')).toHaveCount(0);
    await expect(told).not.toContainText('Lisbon');
    await page.getByRole('searchbox', { name: 'Search' }).fill('');

    // One tool, and the way back after the account got another sign-in.
    await press('Allow a tool');
    await expect(page.getByRole('combobox', { name: 'Account' })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Allow close_issue' })).toHaveCount(0);
    await shot('tools');
    await press('Allow get_issue');
    await expect(status).toHaveText(`${name} may use get_issue now.`);
    setKey(`second-key-of-${name}-4711`);
    await expect(page.getByRole('button', { name: 'Reconnect get_issue' })).toBeVisible({ timeout: 30_000 });
    await press('Reconnect get_issue');
    await press('Allow get_issue');
    await expect(page.getByRole('button', { name: 'Reconnect get_issue' })).toHaveCount(0);
    await expect(page.getByTestId('managed-bot-tool')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    if (width < 768) for (const button of await page.getByTestId('bot-memory').getByRole('button').all()) expect((await button.boundingBox())!.height, (await button.getAttribute('aria-label')) ?? '').toBeGreaterThanOrEqual(44);
    await shot('done');
    expect(answers.length).toBeGreaterThan(10);
    for (const text of [...answers, await page.content()]) expect(text).not.toMatch(/(first|second)-key-of/);

    await context.setOffline(true);
    await expect(page.getByRole('alert')).toContainText('This page may be old.', { timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Edit: Releases go out on Friday' })).toBeVisible();
    await shot('offline');
    await context.setOffline(false);
    await press('Try again');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await press('Back to Bots');
    await expect(page.getByTestId('bots-page')).toBeVisible();
    await context.close();
  });
}

for (const { name, width } of [{ name: 'Broad', width: 1440 }, { name: 'Slim', width: 390 }]) {
  test(`${name}: a draft, the place and the page stay at ${width} px`, async ({ browser }) => {
    setKey(`third-key-of-${name}-0815`);
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const { suggest } = await seedLong(name);
    const button = (label: string | RegExp) => page.getByRole('button', { name: label });
    const field = page.getByRole('textbox', { name: 'Text' });
    const question = page.getByRole('alertdialog', { name: 'Drop your text?' });
    const status = page.getByTestId('bot-memory').getByRole('status');
    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await button(`Memory and tools of ${name}`).press('Enter');
    await expect(button('Edit: Fact 1')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('This computer has no skill with this name.')).toBeVisible();

    // 1. A text that is not saved goes only after a yes, and the page and the keyboard stay with it.
    await button('Edit: Fact 5').click();
    await field.fill('My draft');
    const leaves: Array<() => Promise<void>> = [() => page.keyboard.press('Escape'), () => button('History of: Fact 4').click(), () => button('Back to Bots').press('Enter')];
    for (const leave of leaves) {
      await field.focus();
      await leave();
      await expect(question).toBeVisible();
      await question.getByRole('button', { name: 'Keep writing' }).press('Enter');
      await expect(question).toHaveCount(0);
      await expect(field).toHaveValue('My draft');
    }
    await field.focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(question).toHaveCount(0);
    await expect(field).toBeFocused();

    // 3. What comes later does not move the field: a suggestion, a decision about another one, a failed read.
    await staysPut(field, async () => {
      await suggest('Deploys need a yes');
      await expect(page.getByText('1 new suggestion')).toBeInViewport({ timeout: 20_000 });
    });
    await page.screenshot({ path: join(SHOT_DIR, `${width}-line.png`) });
    await staysPut(field, async () => {
      await context.setOffline(true);
      await expect(page.getByText('This page may be old.')).toBeInViewport({ timeout: 20_000 });
      await page.screenshot({ path: join(SHOT_DIR, `${width}-line-offline.png`) });
      await context.setOffline(false);
      await expect(page.getByText('This page may be old.')).toHaveCount(0, { timeout: 20_000 });
    });
    const row = page.locator(`[data-row="${await page.locator('[data-row]').filter({ has: field }).getAttribute('data-row')}"]`);
    await staysPut(row, async () => {
      await field.fill('Fact 5, shorter');
      await button('Save').click();
      await expect(status).toHaveText(`Saved. ${name} knows it in new chats.`);
      await expect(status).toBeInViewport();
      await expect(button('Edit: Fact 5, shorter')).toBeFocused();
    });

    // 2. The page stays where it is, and the keyboard goes on at the next row.
    await button('Delete: Fact 4').scrollIntoViewIfNeeded();
    const before = await scrolled(page);
    expect(before).toBeGreaterThan(200);
    await button('Delete: Fact 4').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(status).toHaveText('Deleted. You can bring it back under Deleted.');
    await expect(page.locator('[data-row]').filter({ hasText: 'Fact 3' })).toBeFocused();
    expect(Math.abs((await scrolled(page)) - before)).toBeLessThanOrEqual(1);

    // 3. The list of tools and another preview move nothing either.
    await page.route('**/tools/offers', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.continue();
    });
    await button('Allow a tool').click();
    const close = button('Close: Allow a tool');
    await staysPut(close, () => expect(button('Allow get_issue')).toBeVisible({ timeout: 15_000 }));
    await page.screenshot({ path: join(SHOT_DIR, `${width}-tools-close.png`) });
    await button('Allow get_issue').click();
    const tool = page.getByTestId('managed-bot-tool');
    await expect(tool).toBeFocused();
    await expect(tool).toContainText('at 127.0.0.1');
    await expect(tool).toContainText('The bot may use it without asking.');
    const atTool = await scrolled(page);
    await button('Take away get_issue').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Take away' }).click();
    await expect(page.getByRole('heading', { name: 'Connected tools' })).toBeFocused();
    const height = await page.evaluate(() => window.innerHeight);
    expect(Math.abs((await scrolled(page)) - atTool)).toBeLessThan(height / 2);

    const about = page.getByRole('combobox', { name: 'About' });
    const told = page.getByRole('region', { name: 'Text for the bot' });
    await about.selectOption('sample');
    await expect(told).toContainText('Fact 1');
    await told.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await page.route('**/context?*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.continue();
    });
    const below = page.getByRole('heading', { name: 'Skills' });
    const at = await top(below);
    await staysPut(below, async () => {
      await page.getByRole('combobox', { name: 'In a chat with' }).selectOption('others');
      await expect(page.getByText('Loading…')).toBeVisible();
      expect(await told.textContent()).toContain('Fact 1');
      expect(Math.abs((await top(below)) - at)).toBeLessThanOrEqual(1);
      await expect(page.getByText('Loading…')).toHaveCount(0);
    });
    await context.close();
  });
}
