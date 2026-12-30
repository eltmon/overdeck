/**
 * PAN-8169: messages that are sent before the coding agent can start, end to end.
 *
 * An isolated dashboard runs with a fake home folder and a stub `claude`. The stub says that nobody
 * is signed in until a file exists. Then it works like Claude Code: it takes bracketed pastes and
 * writes a transcript. Two pages, each with a browser context of its own, show one conversation:
 * what one page adds, changes or cancels shows in the other one, and after the sign-in each message
 * is in the transcript once.
 *
 * `npm run build` first: the fixture serves the built dashboard from `dist`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8169';
const LINE = 'Your message goes out as soon as you are signed in';

let root: string;
let dashboard: IsolatedDashboard | undefined;
const path = (name: string) => join(root, name);

/** `claude auth status`, and a prompt that records every paste in its log and in the transcript. */
const stubClaude = () => `#!${process.execPath}
const fs = require('node:fs'), { dirname, join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-v') { console.log('2.1.358 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') {
  const loggedIn = fs.existsSync(${JSON.stringify(path('signed-in'))});
  console.log(JSON.stringify({ loggedIn }));
  process.exit(loggedIn ? 0 : 1);
}
const id = args[args.indexOf('--session-id') + 1];
const file = join(${JSON.stringify(path('home'))}, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
fs.mkdirSync(dirname(file), { recursive: true });
let count = 0;
const write = (type, message) => fs.appendFileSync(file, JSON.stringify({
  type, message, sessionId: id, cwd: process.cwd(), uuid: type + ++count, timestamp: new Date().toISOString(),
}) + '\\n');
const prompt = () => process.stdout.write('\\r\\n\\u276f ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004h');
prompt();
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  // Enter counts only after the end of a paste.
  const open = buffer.lastIndexOf('\\x1b[200~'), close = buffer.lastIndexOf('\\x1b[201~');
  if (open > close || !/[\\r\\n]$/.test(buffer)) return;
  const text = buffer.replace(/\\x1b\\[20[01]~/g, '').replace(/\\r\\n?/g, '\\n').trim();
  buffer = '';
  if (!text) return;
  fs.appendFileSync(${JSON.stringify(path('pastes.log'))}, JSON.stringify(text) + '\\n');
  write('user', { role: 'user', content: text });
  write('assistant', { role: 'assistant', id: 'm' + count, model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'On it.' }] });
  prompt();
});
setTimeout(() => process.exit(0), 10 * 60_000);
`;

const pastes = (): string[] => {
  try {
    return readFileSync(path('pastes.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string);
  } catch {
    return [];
  }
};

test.setTimeout(240_000);

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-8169-'));
  mkdirSync(path('home/.local/bin'), { recursive: true });
  writeFileSync(path('home/.local/bin/claude'), stubClaude(), { mode: 0o755 });
  dashboard = await startIsolatedDashboard({ env: { HOME: path('home'), PATH: `${path('home/.local/bin')}:${process.env.PATH}` } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  rmSync(root, { recursive: true, force: true });
});

async function openPage(browser: Browser, url: string): Promise<Page> {
  const context = await browser.newContext();
  await context.addInitScript(() => localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true'));
  const page = await context.newPage();
  await page.goto(`${dashboard!.baseUrl}${url}`, { waitUntil: 'domcontentloaded' });
  return page;
}

async function send(page: Page, text: string): Promise<void> {
  const editor = page.getByTestId('conversation-composer-card').locator('[contenteditable="true"]');
  await editor.click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await expect(editor).toHaveText('');
}

async function shoot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOT_DIR, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((next) => document.documentElement.classList.toggle('dark', next === 'dark'), theme);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-${theme}.png` });
  }
}

test('two pages share the kept messages, and the sign-in sends each one once', async ({ browser }) => {
  const first = await openPage(browser, '/');
  const created = await first.evaluate(async () => {
    const response = await fetch('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Fix the login page', model: 'claude-opus-5-6', harness: 'claude-code' }),
    });
    return { status: response.status, body: await response.json() as { name: string } };
  });
  expect(created.status).toBe(201);
  const url = `/conv/${encodeURIComponent(created.body.name)}`;
  await first.goto(`${dashboard!.baseUrl}${url}`, { waitUntil: 'domcontentloaded' });
  const second = await openPage(browser, url);
  const panel = (page: Page) => page.locator('[data-conversation-panel]').first();

  for (const page of [first, second]) {
    await expect(page.getByTestId('start-wait-notice')).toContainText(LINE, { timeout: 60_000 });
    await expect(page.getByRole('button', { name: 'Sign in to Claude' })).toBeVisible();
    await expect(panel(page).getByText('Fix the login page', { exact: true })).toHaveCount(1);
    await expect(panel(page).getByText('Waiting to be sent')).toHaveCount(1);
  }

  // One page adds; the stored rows show in the other one, in order.
  await send(first, 'Then the sign-up page');
  await send(first, 'And the footer');
  await expect(panel(second).getByText('Waiting to be sent')).toHaveCount(3, { timeout: 30_000 });
  await shoot(second, 'waiting');
  await second.setViewportSize({ width: 390, height: 844 });
  await shoot(second, 'waiting-narrow');
  await second.setViewportSize({ width: 1280, height: 720 });

  // The other page changes one and cancels one.
  await panel(second).getByRole('button', { name: 'Edit' }).nth(1).click();
  await second.getByLabel('Edit queued message').fill('Then the sign-up form');
  await second.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel(first).getByText('Then the sign-up form')).toBeVisible({ timeout: 30_000 });
  await panel(second).getByRole('button', { name: 'Cancel' }).nth(2).click();
  await expect(panel(first).getByText('And the footer')).toHaveCount(0, { timeout: 30_000 });

  await first.reload({ waitUntil: 'domcontentloaded' });
  await expect(panel(first).getByText('Fix the login page', { exact: true })).toHaveCount(1, { timeout: 30_000 });
  await expect(panel(first).getByText('Then the sign-up form')).toHaveCount(1);
  expect(pastes()).toEqual([]);

  // The person signs in. Nobody clicks anything in Overdeck.
  writeFileSync(path('signed-in'), '');
  for (const page of [first, second]) {
    await expect(panel(page).getByText('On it.')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('start-wait-notice')).toHaveCount(0, { timeout: 30_000 });
    await expect(panel(page).getByText('Waiting to be sent')).toHaveCount(0);
    await expect(panel(page).getByText('Fix the login page')).toHaveCount(1);
    await expect(panel(page).getByText('Then the sign-up form')).toHaveCount(1);
  }
  await shoot(first, 'started');
  expect(pastes()).toEqual(['Fix the login page\n\nThen the sign-up form']);
});
