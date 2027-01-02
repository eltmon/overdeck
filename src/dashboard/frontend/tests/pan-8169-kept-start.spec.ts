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
import { claudeProjectsRoot } from '../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8169';
const LINE = 'Your message goes out as soon as you are signed in';

let root: string;
let dashboard: IsolatedDashboard | undefined;
const path = (name: string) => join(root, name);

/** `claude auth status`, and an input line that shows what it holds, and records each sent text in a log and in the transcript. */
const stubClaude = () => `#!${process.execPath}
const fs = require('node:fs'), { dirname, join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-v') { console.log('2.1.358 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') {
  const loggedIn = fs.existsSync(${JSON.stringify(path('signed-in'))});
  console.log(JSON.stringify({ loggedIn }));
  process.exit(loggedIn ? 0 : 1);
}
if (fs.existsSync(${JSON.stringify(path('too-old'))})) {
  console.error('Error: model claude-opus-5-6 requires Claude Code 9.9.9 or newer');
  console.error('    at ' + 'a-very-long-path-without-a-space/'.repeat(8));
  process.exit(1);
}
const id = args[args.indexOf('--session-id') + 1];
const file = join(${JSON.stringify(claudeProjectsRoot(path('home')))}, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
fs.mkdirSync(dirname(file), { recursive: true });
let count = 0;
const write = (type, message) => fs.appendFileSync(file, JSON.stringify({
  type, message, sessionId: id, cwd: process.cwd(), uuid: type + ++count, timestamp: new Date().toISOString(),
}) + '\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004h');
let input = '';
const draw = () => process.stdout.write('\\r\\n' + '\\u2500'.repeat(40) + '\\r\\n\\u276f ' + input.replace(/\\n/g, '\\r\\n  '));
draw();
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  if (buffer.lastIndexOf('\\x1b[200~') > buffer.lastIndexOf('\\x1b[201~')) return; // the paste goes on
  const keys = buffer.replace(/\\x1b\\[[0-9;?]*[@-~]/g, '');
  buffer = '';
  // Like Claude Code: only an Enter that comes alone sends the text.
  if (keys === '\\r') {
    const text = input.trim();
    input = '';
    if (text) {
      fs.appendFileSync(${JSON.stringify(path('pastes.log'))}, JSON.stringify(text) + '\\n');
      write('user', { role: 'user', content: text });
      write('assistant', { role: 'assistant', id: 'm' + count, model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'On it.' }] });
    }
  } else {
    for (const key of keys.replace(/\\r\\n?/g, '\\n')) {
      if (key === '\\x7f') input = input.slice(0, -1);
      else if (key === '\\n' || key >= ' ') input += key;
    }
  }
  draw();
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
  await context.addInitScript(() => {
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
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
    await page.screenshot({ path: `${SHOT_DIR}/${name}-${theme}.png`, animations: 'disabled' });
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
  /** A message in the conversation; its title, which has the same words, is no paragraph. */
  const said = (page: Page, text: string) => panel(page).locator('p').filter({ hasText: text });

  for (const page of [first, second]) {
    await expect(page.getByTestId('start-wait-notice')).toContainText(LINE, { timeout: 60_000 });
    await expect(page.getByRole('button', { name: 'Sign in to Claude' })).toBeVisible();
    await expect(said(page, 'Fix the login page')).toHaveCount(1);
    await expect(panel(page).getByText('Waiting to be sent')).toHaveCount(1);
    await expect(page.getByTestId('composer-model-slot')).toContainText('Opus 5.6');
    // Nothing was lost: it never had a transcript.
    await expect(page.getByText('No transcript')).toHaveCount(0);
    await expect(page.getByLabel('Transcript missing')).toHaveCount(0);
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
  await panel(second).getByRole('button', { name: 'Edit', exact: true }).nth(1).click();
  await second.getByLabel('Edit queued message').fill('Then the sign-up form');
  await second.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(said(first, 'Then the sign-up form')).toBeVisible({ timeout: 30_000 });
  await panel(second).getByRole('button', { name: 'Cancel', exact: true }).nth(2).click();
  await expect(said(first, 'And the footer')).toHaveCount(0, { timeout: 30_000 });

  await first.reload({ waitUntil: 'domcontentloaded' });
  await expect(said(first, 'Fix the login page')).toHaveCount(1, { timeout: 30_000 });
  await expect(said(first, 'Then the sign-up form')).toHaveCount(1);
  expect(pastes()).toEqual([]);

  // The person signs in. Nobody clicks anything in Overdeck.
  writeFileSync(path('signed-in'), '');
  for (const page of [first, second]) {
    await expect(panel(page).getByText('On it.')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('start-wait-notice')).toHaveCount(0, { timeout: 30_000 });
    await expect(panel(page).getByText('Waiting to be sent')).toHaveCount(0);
    await expect(said(page, 'Fix the login page')).toHaveCount(1);
    await expect(said(page, 'Then the sign-up form')).toHaveCount(1);
  }
  await shoot(first, 'started');
  expect(pastes()).toEqual(['Fix the login page\n\nThen the sign-up form']);
});

test('a start that fails says why, shows what the program wrote, and starts with Try again (PAN-8476)', async ({ browser }) => {
  writeFileSync(path('signed-in'), '');
  writeFileSync(path('too-old'), '');
  const page = await openPage(browser, '/');
  const name = await page.evaluate(async () => {
    const response = await fetch('/api/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Tidy the header', model: 'claude-opus-5-6', harness: 'claude-code' }),
    });
    return (await response.json() as { name: string }).name;
  });
  await page.goto(`${dashboard!.baseUrl}/conv/${encodeURIComponent(name)}`, { waitUntil: 'domcontentloaded' });
  const notice = page.getByTestId('start-wait-notice');
  await expect(notice).toContainText('Claude Code did not start, because it is too old. Update it, then try again.', { timeout: 90_000 });
  const details = page.getByLabel('Details of the failed start');
  for (const [size, width, height] of [['1440', 1440, 900], ['390', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await shoot(page, `failed-closed-${size}`);
    await page.getByRole('button', { name: 'Show details' }).click();
    await expect(details).toContainText('requires Claude Code 9.9.9 or newer');
    await shoot(page, `failed-open-${size}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.getByRole('button', { name: 'Hide details' }).click();
  }
  rmSync(path('too-old'));
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(notice).toHaveCount(0, { timeout: 90_000 });
  expect(pastes()).toContain('Tidy the header');
});
