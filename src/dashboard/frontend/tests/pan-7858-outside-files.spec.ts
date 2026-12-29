/**
 * PAN-7858 — a link to a file outside of the home folder and the projects asks first, then opens
 * it read only. Runs against an isolated dashboard (its own temp `OVERDECK_HOME`, `HOME` and port,
 * never the operator's live one); the outside files are in a second temp folder.
 *
 * Each test uses its own files, because a permission stays in the server. Pictures go to
 * `test-results/pan-7858/` and are not committed.
 *
 * `npm run build` first: the fixture serves `dist`.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Browser, type BrowserContextOptions, type Locator, type Page } from '@playwright/test';

import { createConversation } from '../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { claudeProjectDir, claudeProjectsRoot } from '../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = join('test-results', 'pan-7858');
const NAME = 'pan-7858-outside-files';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** The folder of each file, its name and its text. */
const FILES = [
  ['site-survey', 'north-wall.md', '# North wall\n\nThe north wall is 4.2 m high.\n'],
  ['reports', 'march.md', '# March\n\nMarch was dry.\n'],
  ['reports', 'april.md', '# April\n\nApril was wet.\n'],
  ['measurements', 'run.log', 'sensor 7 started\nsensor 7 stopped\n'],
  ['measurements', 'dark.md', '# Dark\n'],
  ['pictures', 'roof.png', PNG],
] as const;

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let dashboard: IsolatedDashboard;
let outside = '';
let conversationId = 0;

/** Write the transcript and the conversation row into the temp home, before the server opens it. */
function seedConversation(home: string): void {
  const saved = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
  try {
    const sessionId = randomUUID();
    const projectDir = claudeProjectDir(home, claudeProjectsRoot(join(home, 'user-home')));
    mkdirSync(projectDir, { recursive: true });
    const links = FILES.map(([folder, name]) => `- [${name}](${join(outside, folder, name)})`).join('\n');
    const base = { sessionId, cwd: home, timestamp: new Date().toISOString() };
    const records = [
      { ...base, type: 'user', uuid: 'm0', parentUuid: null, message: { role: 'user', content: [{ type: 'text', text: 'Where are the files?' }] } },
      {
        ...base, type: 'assistant', uuid: 'm1', parentUuid: 'm0',
        message: { id: 'msg_m1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: `They are on the shared disk:\n\n${links}` }] },
      },
    ];
    writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    createConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: home, claudeSessionId: sessionId, harness: 'claude-code', title: 'Files on the shared disk', workspaceId: null });
  } finally {
    closeOverdeckDatabase();
    if (saved === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = saved;
  }
}

test.beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), 'pan-7858-home-'));
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7858-outside-')));
  for (const [folder, name, text] of FILES) {
    mkdirSync(join(outside, folder), { recursive: true });
    writeFileSync(join(outside, folder, name), text, name.endsWith('.png') ? 'base64' : 'utf8');
  }
  mkdirSync(join(home, 'user-home'), { recursive: true });
  seedConversation(home);
  dashboard = await startIsolatedDashboard({ home, env: { HOME: join(home, 'user-home') } });
  const row = (await (await fetch(`${dashboard.baseUrl}/api/conversations/${NAME}`)).json()) as { id: number };
  conversationId = row.id;
});
test.afterAll(async () => {
  await dashboard?.stop();
  if (outside) rmSync(outside, { recursive: true, force: true });
});

async function openPage(browser: Browser, theme: 'light' | 'dark', options: BrowserContextOptions = {}): Promise<Page> {
  // The phone page follows the color scheme of the system, the desktop page the stored theme.
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme, ...options });
  await context.addInitScript((value) => {
    localStorage.setItem('overdeck.ui.theme', value);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, theme);
  const { host } = new URL(dashboard.baseUrl);
  await context.route((url) => /^https?:$/.test(url.protocol) && url.host !== host, (route) => route.abort());
  return context.newPage();
}

const link = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(name.replace('.', '\\.')) }).first();
const notice = (page: Page) => page.getByTestId('outside-file-notice');

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`) });
}

/** Go back to the conversation, whose tab can be behind the file. */
async function showLink(page: Page, name: string): Promise<Locator> {
  if (!(await link(page, name).isVisible())) await page.getByRole('tab', { name: /Files on the shared disk/ }).first().click();
  await expect(link(page, name)).toBeVisible({ timeout: 30_000 });
  return link(page, name);
}

test('a Markdown file asks, Open anyway shows it, and an allowed folder does not ask again', async ({ browser }) => {
  const page = await openPage(browser, 'light');
  await page.goto(`${dashboard.baseUrl}/conv/${conversationId}`);
  await (await showLink(page, 'north-wall.md')).click();
  await expect(notice(page)).toContainText('This file is outside of your projects', { timeout: 30_000 });
  await expect(page.getByTestId('outside-file-path')).toHaveText(join(outside, 'site-survey', 'north-wall.md'));
  await shoot(page, 'message-light');
  await notice(page).getByRole('button', { name: 'Open anyway' }).click();
  await expect(page.getByTestId('editor-pane-textarea')).toHaveValue(/The north wall is 4\.2 m high/);
  await expect(page.getByTestId('editor-pane-textarea')).toHaveAttribute('readonly', '');
  await expect(page.getByTestId('editor-pane-readonly-note')).toHaveText('Read only, outside of your projects.');
  await shoot(page, 'opened-light');

  await (await showLink(page, 'march.md')).click();
  await notice(page).getByRole('button', { name: 'Always allow the folder "reports"' }).click();
  await expect(page.getByTestId('editor-pane-textarea')).toHaveValue(/March was dry/);

  await (await showLink(page, 'april.md')).click();
  await expect(page.getByTestId('editor-pane-textarea')).toHaveValue(/April was wet/);
  await expect(notice(page)).toHaveCount(0);

  await page.goto(`${dashboard.baseUrl}/settings#security-outside-folders`);
  const panel = page.locator('#security-outside-folders');
  await expect(panel).toContainText(join(outside, 'reports'), { timeout: 30_000 });
  await panel.scrollIntoViewIfNeeded();
  await shoot(page, 'settings-light');
  await panel.getByRole('button', { name: /^Remove/ }).click();
  await expect(panel).toContainText('No folder is allowed.');
  await page.context().close();
});

test('a text file opens in a tab beside the chat, and a picture over it', async ({ browser }) => {
  const page = await openPage(browser, 'light');
  await page.goto(`${dashboard.baseUrl}/conv/${conversationId}`);
  await (await showLink(page, 'run.log')).click();
  await notice(page).getByRole('button', { name: 'Open anyway' }).click();
  await expect(page.getByTestId('outside-file-view')).toContainText('sensor 7 started', { timeout: 30_000 });

  await (await showLink(page, 'roof.png')).click();
  const dialog = page.getByRole('dialog', { name: 'roof.png' });
  await dialog.getByRole('button', { name: 'Open anyway' }).click();
  await expect(dialog.getByRole('img').first()).toBeVisible({ timeout: 30_000 });
  await page.context().close();
});

test('the message in the dark theme', async ({ browser }) => {
  const page = await openPage(browser, 'dark');
  await page.goto(`${dashboard.baseUrl}/conv/${conversationId}`);
  await (await showLink(page, 'dark.md')).click();
  await expect(notice(page).getByRole('button', { name: 'Open anyway' })).toBeVisible({ timeout: 30_000 });
  await shoot(page, 'message-dark');
  await page.context().close();
});

for (const theme of ['light', 'dark'] as const) {
  test(`the message on the phone page, ${theme}`, async ({ browser }) => {
    const page = await openPage(browser, theme, { viewport: { width: 390, height: 844 }, hasTouch: true });
    await page.goto(`${dashboard.baseUrl}/m?conversation=${conversationId}`);
    await expect(link(page, 'dark.md')).toBeVisible({ timeout: 30_000 });
    await link(page, 'dark.md').tap();
    await expect(notice(page)).toBeVisible({ timeout: 30_000 });
    const buttons = notice(page).getByRole('button');
    await expect(buttons).toHaveText(['Open anyway', 'Always allow the folder "measurements"', 'Copy path']);
    for (const button of await buttons.all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
      // The dialog zooms in, so a button is smaller for a moment.
      await expect.poll(async () => (await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.locator('html').evaluate((html) => html.classList.contains('dark'))).toBe(theme === 'dark');
    await shoot(page, `phone-${theme}`);
    if (theme === 'dark') {
      await buttons.first().tap();
      // Markdown opens in the editor over the page, and Back closes it (PAN-7869).
      const text = page.getByTestId('editor-pane-textarea');
      await expect(text).toHaveValue(/# Dark/);
      await expect(text).toHaveAttribute('readonly', '');
      await page.goBack();
      await expect(text).toHaveCount(0);
      await expect(link(page, 'dark.md')).toBeVisible();
    }
    await page.context().close();
  });
}
