/**
 * PAN-7816: the message box in a real browser. The unit tests run in happy-dom, which types no
 * characters, selects nothing on a triple click and has no input method, so an update of Lexical
 * can change all three unseen.
 *
 * Runs against an isolated dashboard; `npm run build` first. The input method runs through the
 * DevTools protocol, which only Chromium offers.
 */
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
test.use({ viewport: { width: 900, height: 700 }, permissions: ['clipboard-read', 'clipboard-write'] });

const CONVERSATION = {
  id: 7816,
  name: 'conv-7816-message-box',
  title: 'Message box',
  tmuxSession: 'conv-7816-message-box',
  status: 'active',
  cwd: '/repos/overdeck',
  sessionAlive: true,
  harness: 'claude-code',
  model: 'claude-opus-5-5',
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const boxOf = (page: Page) => page.locator('[data-composer-editor] [contenteditable]');
/** The text as the page shows it, one entry per line. */
const linesOf = async (page: Page) => (await boxOf(page).innerText()).split(/\n+/);

/** Opens the conversation and returns the texts of the messages it sends. */
async function open(page: Page, kickoff: { held: boolean; text?: string } = { held: false }): Promise<string[]> {
  const messages: string[] = [];
  await page.addInitScript(() => localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false'));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/conversations/${CONVERSATION.id}`, (route) => route.fulfill({ json: CONVERSATION }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/conversations/${CONVERSATION.name}/**`, (route) => {
    const request = route.request();
    if (request.url().endsWith('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false } });
    if (request.url().endsWith('/kickoff')) return route.fulfill({ json: kickoff });
    if (request.url().endsWith('/message') && request.method() === 'POST') {
      messages.push((request.postDataJSON() as { message: string }).message);
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: [] });
  });
  await page.route('**/api/health', (route) => route.fulfill({ json: { status: 'ok' } }));
  // An upload that never ends keeps the box locked.
  await page.route('**/upload-image', () => undefined);
  await page.goto(`${dashboard.baseUrl}/popout/conversation/${CONVERSATION.id}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('conversation-composer-card')).toBeVisible({ timeout: 30_000 });
  return messages;
}

async function paste(page: Page, text: string, html?: string): Promise<void> {
  await page.evaluate(async (data) => {
    const items: Record<string, Blob> = { 'text/plain': new Blob([data.text], { type: 'text/plain' }) };
    if (data.html) items['text/html'] = new Blob([data.html], { type: 'text/html' });
    await navigator.clipboard.write([new ClipboardItem(items)]);
  }, { text, html });
  await page.keyboard.press('ControlOrMeta+v');
}

test('Shift+Enter makes a new line and Enter sends the text once', async ({ page }) => {
  const messages = await open(page);
  await boxOf(page).click();
  await page.keyboard.type('first line');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('second line');
  await expect.poll(() => linesOf(page)).toEqual(['first line', 'second line']);
  await page.keyboard.press('Enter');
  await expect.poll(() => messages).toEqual(['first line\nsecond line']);
  await expect(boxOf(page)).toHaveText('');
});

test('pasted lines and rich text arrive as plain text', async ({ page }) => {
  const messages = await open(page);
  await boxOf(page).click();
  await paste(page, 'one\ntwo\nthree ');
  await expect.poll(() => linesOf(page)).toEqual(['one', 'two', 'three ']);
  await paste(page, 'bold and a link', '<p><b>bold</b> and <a href="https://example.com">a link</a></p>');
  await expect.poll(() => linesOf(page)).toEqual(['one', 'two', 'three bold and a link']);
  await expect(boxOf(page).locator('a, b, strong')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect.poll(() => messages).toEqual(['one\ntwo\nthree bold and a link']);
});

test('undo takes a paste back and redo brings it again', async ({ page }) => {
  await open(page);
  await boxOf(page).click();
  await page.keyboard.type('typed');
  await paste(page, ' and pasted');
  await expect(boxOf(page)).toHaveText('typed and pasted');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(boxOf(page)).toHaveText('typed');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(boxOf(page)).toHaveText('typed and pasted');
});

test('Enter inside an input method sends nothing until the text is accepted', async ({ page }) => {
  const messages = await open(page);
  await boxOf(page).click();
  const cdp = await page.context().newCDPSession(page);
  for (const text of ['に', 'にほ', 'にほん', 'にほんご']) {
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await expect(boxOf(page)).toHaveText(text);
  }
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: 'Enter', windowsVirtualKeyCode: 229 });
  await cdp.send('Input.insertText', { text: '日本語' });
  await expect(boxOf(page)).toHaveText('日本語');
  expect(messages).toEqual([]);
  await page.keyboard.press('Enter');
  await expect.poll(() => messages).toEqual(['日本語']);
});

test('a triple click selects one paragraph, and typing keeps the next one', async ({ page }) => {
  await open(page, { held: true, text: 'first paragraph\nsecond paragraph\nthird paragraph' });
  await expect(boxOf(page).locator('p')).toHaveCount(3);
  await boxOf(page).getByText('second paragraph').click({ clickCount: 3 });
  await page.keyboard.type('X');
  await expect(boxOf(page).locator('p')).toHaveText(['first paragraph', 'X', 'third paragraph']);
});

test('the locked box keeps its role, hint and tab stop, and takes typing after the lock', async ({ page }) => {
  await open(page);
  await page.getByTestId('composer-attach-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByText(/^(Uploading|Saving)/)).toBeVisible();
  const hint = await boxOf(page).getAttribute('aria-placeholder');
  expect(hint).toBeTruthy();
  await boxOf(page).click();
  await page.keyboard.type('wait for it');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Waiting for 1 upload, then sending')).toBeVisible();
  const box = boxOf(page);
  await expect(box).toHaveAttribute('role', 'textbox');
  await expect(box).toHaveAttribute('aria-readonly', 'true');
  await expect(box).toHaveAttribute('aria-placeholder', hint!);
  await expect(box).toHaveAttribute('tabindex', '0');

  await page.getByRole('button', { name: 'Cancel sending' }).click();
  await expect(box).toHaveAttribute('contenteditable', 'true');
  await expect(box).not.toHaveAttribute('tabindex');
  await box.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('!');
  await expect(box).toHaveText('wait for it!');
});
