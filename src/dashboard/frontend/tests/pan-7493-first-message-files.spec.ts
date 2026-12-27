/**
 * PAN-7493 WI-6: the first message in the project page box and in the New
 * conversation dialog, in a real browser. Uploads reach the real isolated
 * server; the test answers the create and the read of the moved file, because
 * no conversation is started. The microphone is Chromium's fake device, and the
 * test plays the transcription server.
 *
 * `npm run build` first. To save the pictures:
 *
 *   cd src/dashboard/frontend && FIRST_FILES_SCREENSHOT_DIR=<repo>/docs/screenshots/pan-7493 \
 *     npx playwright test tests/pan-7493-first-message-files.spec.ts -g png
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { HOME, PROJECT_KEY, openSeededHome } from './fixtures/project-home.js';
import { setLook, startLookDashboard } from './fixtures/theme-pages.js';

test.setTimeout(120_000);
test.use({
  viewport: { width: 1280, height: 900 },
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const ISSUES = [{ id: 'PAN-203', title: 'Slack bot: reply in threads', state: 'working' }];
const SPOKEN = 'read the attached notes';

let dashboard: IsolatedDashboard;
let clients = 0;

test.beforeAll(async () => {
  dashboard = await startLookDashboard('blueprint');
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

interface Host {
  name: string;
  root: (page: Page) => Locator;
  field: (page: Page) => Locator;
  attachInput: string;
  /** Opens the box from Project Home, also when it holds a draft. */
  open: (page: Page) => Promise<void>;
  /** The button that sends. */
  send: (page: Page) => Locator;
}

const HOSTS: Host[] = [
  {
    name: 'the project page box',
    root: (page) => page.getByTestId('home-message-box'),
    field: (page) => page.getByTestId('home-message-box').getByRole('textbox', { name: 'Start a conversation or an issue' }),
    attachInput: 'home-message-attach-input',
    open: async (page) => {
      await page.locator(HOME).getByRole('button', { name: /^(New conversation|Continue draft)$/ }).click();
    },
    send: (page) => page.getByTestId('home-message-box').getByRole('button', { name: 'Start conversation' }),
  },
  {
    name: 'the dialog',
    root: (page) => page.getByRole('dialog', { name: 'New conversation' }),
    field: (page) => page.getByRole('dialog', { name: 'New conversation' }).getByRole('textbox', { name: 'First message' }),
    attachInput: 'new-conversation-attach-input',
    open: async (page) => {
      await page.locator(HOME).getByRole('button', { name: /^New conversation options/ }).click();
      await page.getByRole('menuitem', { name: 'New conversation with options…' }).click();
      await expect(page.getByLabel('Project', { exact: true })).toHaveValue(PROJECT_KEY);
    },
    send: (page) => page.getByRole('button', { name: 'Create conversation' }),
  },
];

/** Opens Project Home, records every create, and answers it as the server does: with the moved paths. */
async function openHome(page: Page, theme: 'light' | 'dark' = 'light') {
  await openSeededHome(page, dashboard.baseUrl, { theme, issues: ISSUES });
  // The server takes 10 uploads a minute from one client; each test is its own client.
  const client = `10.74.93.${++clients}`;
  await page.route('**/upload-image', (route) => route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': client } }));
  const creates: Array<Record<string, unknown>> = [];
  const conversation: Record<string, unknown> = {
    id: 42, name: 'conv-new', title: 'New chat', tmuxSession: 'conv-new', status: 'active', sessionAlive: false,
    createdAt: new Date().toISOString(), endedAt: null, lastAttachedAt: null, cwd: '/home/dev/Projects/overdeck',
    projectKey: PROJECT_KEY, model: 'claude-opus-5-5', harness: 'claude-code', issueId: null,
  };
  await page.route('**/api/conversations', (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: creates.length > 0 ? [conversation] : [] });
    const body = route.request().postDataJSON() as { attachments?: string[] };
    creates.push(body);
    const moved = (body.attachments ?? []).map((file) => path.join(dashboard.home, 'conversation-attachments', 'conv-new', path.basename(file)));
    return route.fulfill({ json: { ...conversation, attachments: moved } });
  });
  await page.route(/\/api\/conversations\/(42|conv-new)$/, (route) => route.fulfill({ json: conversation }));
  await page.route(/\/api\/conversations\/conv-new\/[^?]+/, (route) => {
    const url = route.request().url();
    if (url.includes('/attachments/')) return route.fulfill({ contentType: 'image/png', body: PNG });
    if (url.endsWith('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false } });
    if (url.endsWith('/kickoff')) return route.fulfill({ json: { held: false } });
    if (url.endsWith('/bookmarks')) return route.fulfill({ json: { bookmarks: [] } });
    if (url.endsWith('/scheduled-messages')) return route.fulfill({ json: { supported: true, limit: null, messages: [] } });
    return route.fulfill({ status: 404, json: { error: 'not in this test' } });
  });
  return { creates };
}

/** A paste or a drop of one file, as the browser delivers it. */
async function give(target: Locator, how: 'paste' | 'drop', name: string, type: string, bytes: Buffer): Promise<void> {
  await target.evaluate((element, file) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0))], file.name, { type: file.type }));
    const init = { bubbles: true, cancelable: true };
    element.dispatchEvent(file.how === 'paste'
      ? new ClipboardEvent('paste', { ...init, clipboardData: data })
      : new DragEvent('drop', { ...init, dataTransfer: data }));
  }, { how, name, type, base64: bytes.toString('base64') });
}

const uploaded = (host: Host, page: Page) => host.root(page).getByText('Uploaded');

for (const host of HOSTS) {
  test.describe(host.name, () => {
    test('takes a pasted, a dropped and a chosen file, shows and removes them, and sends only a picture', async ({ page }) => {
      const { creates } = await openHome(page);
      await host.open(page);
      await give(host.field(page), 'paste', 'pasted.png', 'image/png', PNG);
      await give(host.field(page), 'drop', 'dropped.md', 'text/markdown', Buffer.from('# Notes'));
      const chooser = page.waitForEvent('filechooser');
      await host.root(page).getByRole('button', { name: 'Attach files' }).click();
      await (await chooser).setFiles({ name: 'chosen.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
      await expect(uploaded(host, page)).toHaveCount(3);

      // Escape in the viewer closes only the viewer.
      await host.root(page).getByTitle('View pasted.png').click();
      await expect(page.getByTestId('image-lightbox')).toBeVisible();
      const shown = await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('[data-testid="image-lightbox"]') !== null);
      expect(shown).toBe(true);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('image-lightbox')).toHaveCount(0);
      await expect(host.field(page)).toBeVisible();

      await host.root(page).getByTitle('Remove dropped.md').click();
      await host.root(page).getByTitle('Remove chosen.json').click();
      await expect(uploaded(host, page)).toHaveCount(1);
      await host.field(page).click();
      await page.keyboard.press('Enter');

      await expect.poll(() => creates.length).toBe(1);
      const { attachments, draftId } = creates[0] as { attachments: string[]; draftId: string };
      expect(creates[0]).toMatchObject({ projectKey: PROJECT_KEY });
      expect(creates[0]).not.toHaveProperty('message');
      expect(attachments).toHaveLength(1);
      expect(path.dirname(attachments[0]!)).toBe(path.join(dashboard.home, 'conversation-attachments', `draft-${draftId}`));
      expect(await readFile(attachments[0]!)).toEqual(PNG);

      const row = page.getByTestId('first-message-row');
      await expect(row).toBeVisible({ timeout: 15_000 });
      await expect(row.locator('img')).toHaveJSProperty('naturalWidth', 1);
      await expect(host.root(page)).toHaveCount(0);
    });

    test('puts speech into the text, and keeps text and file over Escape and a reload', async ({ page }) => {
      const { creates } = await openHome(page);
      await page.routeWebSocket(/\/ws\/voice/, (ws) => {
        let heard = false;
        ws.onMessage((message) => {
          if (typeof message === 'string') {
            if ((JSON.parse(message) as { type: string }).type === 'stop') ws.send(JSON.stringify({ type: 'transcript:finalized' }));
          } else if (!heard) {
            heard = true;
            ws.send(JSON.stringify({ type: 'transcript:committed', text: SPOKEN }));
          }
        });
      });
      await host.open(page);
      await page.getByTestId(host.attachInput).setInputFiles({ name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes') });
      await expect(uploaded(host, page)).toHaveCount(1);
      await host.root(page).getByRole('button', { name: 'Voice input' }).click();
      const voice = host.root(page).getByTestId('voice-widget');
      await voice.getByRole('button', { name: 'Start', exact: true }).click();
      await voice.getByRole('button', { name: 'Insert transcript' }).click();
      await expect(host.field(page)).toHaveText(SPOKEN);

      await host.field(page).click();
      await page.keyboard.press('Escape');
      await expect(host.root(page)).toHaveCount(0);
      await host.open(page);
      await expect(host.field(page)).toHaveText(SPOKEN);
      await expect(uploaded(host, page)).toHaveCount(1);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
      await expect(page.locator(HOME)).toBeVisible({ timeout: 30_000 });
      await host.open(page);
      await expect(host.field(page)).toHaveText(SPOKEN);
      await expect(host.root(page).getByText('notes.md')).toBeVisible();
      await expect(uploaded(host, page)).toHaveCount(1);
      await host.send(page).click();
      await expect.poll(() => creates.length).toBe(1);
      expect(creates[0]).toMatchObject({ message: SPOKEN, attachments: [expect.stringMatching(/\/draft-[^/]+\/[^/]+\.md$/)] });
    });

    test('opens the @ menu inside the viewport, next to the caret', async ({ page }) => {
      await openHome(page);
      await host.open(page);
      await host.field(page).click();
      await page.keyboard.type('Look at @');
      const menu = page.getByRole('listbox', { name: 'Files' });
      await expect(menu).toBeVisible();
      const caret = await page.evaluate(() => {
        const { left, top, bottom } = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
        return { left, top, bottom };
      });
      const box = (await menu.boundingBox())!;
      const viewport = page.viewportSize()!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      expect(Math.abs(box.x - caret.left)).toBeLessThan(24);
      expect(Math.min(Math.abs(box.y - caret.bottom), Math.abs(caret.top - (box.y + box.height)))).toBeLessThan(24);
      // On top of everything, the dialog included.
      const onTop = await menu.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      });
      expect(onTop).toBe(true);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(host.field(page)).toBeVisible();
    });

    for (const theme of ['light', 'dark'] as const) {
      test(`png: a picture and a file, Blueprint ${theme}`, async ({ page }) => {
        await openHome(page, theme);
        await setLook(page, 'blueprint', theme === 'dark');
        const picture = await page.screenshot({ clip: { x: 0, y: 0, width: 640, height: 400 } });
        await host.open(page);
        await give(host.field(page), 'paste', 'screenshot.png', 'image/png', picture);
        await page.getByTestId(host.attachInput).setInputFiles({ name: 'server.log', mimeType: 'text/plain', buffer: Buffer.from('GET /login 302\n'.repeat(90)) });
        await expect(uploaded(host, page)).toHaveCount(2);
        await host.field(page).click();
        await page.keyboard.type('slack');
        if (host.attachInput === 'home-message-attach-input') {
          await expect(host.root(page).getByText("An issue can't take files. The 2 attached files stay in this box.")).toBeVisible();
        }
        await host.root(page).getByAltText('screenshot.png').scrollIntoViewIfNeeded();
        await page.evaluate(() => document.fonts.ready);
        const dir = process.env.FIRST_FILES_SCREENSHOT_DIR;
        const file = `${host.attachInput === 'home-message-attach-input' ? 'box' : 'dialog'}-blueprint-${theme}.png`;
        await page.screenshot({ path: dir ? path.join(dir, file) : test.info().outputPath(file), animations: 'disabled' });
      });
    }
  });
}

test('an issue chosen with a file attached leaves the file in the draft', async ({ page }) => {
  const [box] = HOSTS as [Host, Host];
  const { creates } = await openHome(page);
  await box.open(page);
  await give(box.field(page), 'paste', 'pasted.png', 'image/png', PNG);
  await expect(uploaded(box, page)).toHaveCount(1);
  await page.keyboard.type('slack');
  await expect(box.root(page).getByText("An issue can't take files. The attached file stays in this box.")).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/issues\/PAN-203/);
  expect(creates).toEqual([]);

  await page.goBack();
  await expect(page.locator(HOME)).toBeVisible({ timeout: 30_000 });
  await page.locator(HOME).getByRole('button', { name: 'Continue draft' }).click();
  await expect(box.field(page)).toHaveText('');
  await expect(box.root(page).getByAltText('pasted.png')).toBeVisible();
});
