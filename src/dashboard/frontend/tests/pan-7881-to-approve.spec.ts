/**
 * PAN-7881 — "To approve" on the desktop and on the phone, on an isolated dashboard with a fake list.
 * `npm run build` first: the fixture serves the built frontend. Every width checks that nothing is wider
 * than the page, and the phone checks that the edit field stays above the keyboard.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-7881';
const LONG = 'Please look at https://example.com/a/very/long/address/that/has/no/space/in/it/at/all/and/goes/on/and/on and fix the login page. ';

const TARGET = {
  issueId: null, conversation: null, projectKey: 'web', projects: [], issueTitle: null, issueUrl: null, conversationTitle: null, projectName: 'Website',
  ended: false, model: 'claude-opus-5-6', plan: 'Claude Max',
};
const ENTRY = {
  id: 'm-1', kind: 'message', service: 'google-chat', status: 'waiting', revision: 1, writerId: 'users/2', writerName: 'Mia', placeLabel: 'Launch room',
  text: LONG.repeat(12), quoted: 'The build broke.', thread: null, files: 0, repeats: 1, arrivedAt: new Date(Date.now() - 600_000).toISOString(),
  target: TARGET, answerFirst: false, answers: null, lastError: null,
};
const FEED = {
  entries: [
    {
      ...ENTRY, files: 4,
      attachments: {
        state: 'ready',
        kept: [
          { n: 1, name: 'screenshot-of-the-login-page-with-a-very-long-name-that-has-no-space-in-it.png', type: 'image/png', size: 48_200 },
          { n: 2, name: 'notes.txt', type: 'text/plain', size: 1_900 },
          { n: 3, name: 'plan.pdf', type: 'application/pdf', size: 2_097_152 },
        ],
        left: [{ name: 'budget', why: 'it is in Google Drive' }],
      },
    },
    { ...ENTRY, id: 'm-2', service: 'slack', writerName: 'Tom', placeLabel: '#dev', text: 'Why is CI red?', quoted: null, target: { ...TARGET, projectKey: null, projectName: null, projects: [{ key: 'web', name: 'Website' }] } },
    { ...ENTRY, id: 'm-3', kind: 'answer', text: 'The login page failed because the session expired.', quoted: null, answerFirst: null, answers: 'Why does the login fail?' },
  ],
  decided: [{
    id: 'm-0', kind: 'message', service: 'slack', status: 'sent', writerId: 'U2', writerName: 'Mia', placeLabel: '#dev', text: 'the first text',
    arrivedAt: ENTRY.arrivedAt, endedAt: ENTRY.arrivedAt, editedText: 'the edited text', reason: null,
  }],
  othersCanWrite: true, noticeSeen: false,
};

const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="700"><rect width="1200" height="700" fill="#8899bb"/><rect x="400" y="200" width="400" height="300" fill="#fff"/></svg>';

test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
});

let shot: Buffer | null = null;
async function picture(browser: Browser): Promise<Buffer> {
  if (shot !== null) return shot;
  const page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
  await page.setContent(`<body style="margin:0">${PICTURE}`);
  shot = await page.screenshot();
  await page.close();
  return shot;
}

/** The files of the first entry: a real picture, the start of a text, a name with its size, and what stays out. */
async function showsTheFiles(page: Page): Promise<void> {
  const card = page.locator('[data-entry-id="m-1"]');
  const image = card.getByRole('img', { name: /screenshot-of-the-login-page/ });
  await image.scrollIntoViewIfNeeded();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1200);
  await expect(card.getByText('These are the first 2,000 characters.')).toBeVisible();
  await expect(card.getByText('plan.pdf')).toBeVisible();
  await expect(card.getByText('it is in Google Drive')).toBeVisible();
}

async function open(browser: Browser, path: string, viewport: { width: number; height: number }, phone: boolean, feed: object = FEED): Promise<{ page: Page; sent: unknown[] }> {
  const context = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone });
  const page = await context.newPage();
  const sent: unknown[] = [];
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'csrf-1' } }));
  await page.route('**/api/to-approve', (route) => route.fulfill({ json: feed }));
  await page.route('**/api/to-approve/*/approve', (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { status: 'sent', nothingStarted: null } });
  });
  // The page names the kind itself, so the picture is made here and handed over as a real PNG.
  await page.route('**/api/to-approve/*/files/1', async (route) => route.fulfill({ body: await picture(browser), contentType: 'image/png' }));
  await page.route('**/api/to-approve/*/files/2', (route) => route.fulfill({ body: LONG.repeat(20), contentType: 'application/octet-stream' }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}${path}`);
  return { page, sent };
}

const fitsThePage = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test('desktop: the button opens the list beside Needs you', async ({ browser }) => {
  const { page } = await open(browser, '/', { width: 1280, height: 900 }, false);
  await page.getByTestId('to-approve-indicator').click();
  await expect(page.getByTestId('to-approve-card')).toHaveCount(3);
  // The panel shows the notice, so the toast is gone.
  await expect(page.getByRole('button', { name: 'Got it' })).toHaveCount(1);
  await page.screenshot({ path: `${SHOT_DIR}/desktop.png` });
  await showsTheFiles(page);
  await page.screenshot({ path: `${SHOT_DIR}/desktop-files.png` });
  expect(await fitsThePage(page)).toBe(true);
  await page.context().close();
});

for (const width of [390, 360]) {
  test(`phone at ${width} px: the tab, and an edit with the keyboard open`, async ({ browser }) => {
    const { page, sent } = await open(browser, '/m?tab=to-approve&entry=m-3', { width, height: 844 }, true);
    await expect(page.getByTestId('to-approve-card')).toHaveCount(3);
    const answer = page.locator('[data-entry-id="m-3"]');
    await expect(answer).toBeInViewport();
    const tabs = page.getByRole('navigation', { name: 'Phone sections' }).getByRole('button');
    expect(await tabs.evaluateAll((all) => all.filter((tab) => tab.scrollWidth > tab.clientWidth).map((tab) => tab.textContent))).toEqual([]);
    await page.screenshot({ path: `${SHOT_DIR}/phone-${width}.png` });
    expect(await fitsThePage(page)).toBe(true);

    await answer.getByRole('button', { name: 'Edit' }).click();
    const field = answer.getByRole('textbox');
    await field.fill('The session expired.');
    // The keyboard takes the lower part of the screen.
    await page.setViewportSize({ width, height: 460 });
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport({ ratio: 0.9 });
    await page.screenshot({ path: `${SHOT_DIR}/phone-${width}-keyboard.png` });
    await answer.getByRole('button', { name: 'Send the edited answer' }).click();
    await expect.poll(() => sent).toEqual([{ revision: 1, text: 'The session expired.' }]);
    await page.context().close();
  });
}

test('phone: the files of a message (PAN-7891)', async ({ browser }) => {
  const { page, sent } = await open(browser, '/m?tab=to-approve&entry=m-1', { width: 360, height: 844 }, true);
  await showsTheFiles(page);
  await page.screenshot({ path: `${SHOT_DIR}/phone-files.png` });
  expect(await fitsThePage(page)).toBe(true);
  const card = page.locator('[data-entry-id="m-1"]');
  for (const button of await card.getByRole('button', { name: 'Download' }).all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await card.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect.poll(() => sent).toEqual([{ revision: 1, withFiles: true }]);
  await page.context().close();
});

// PAN-8250: an answer that brings files. The pictures go into the pull request.
const PATCH = '--- a/src/login.ts\n+++ b/src/login.ts\n@@ -12,3 +12,4 @@ export function login() {\n   const session = readSession();\n-  if (session.expired) return null;\n+  if (session.expired) return renew(session);\n   return session;\n }\n';
const SHOT = { n: 1, name: 'login-page.png', type: 'image/png', size: 48_200 };
const LONG_PATCH = `${PATCH}${Array.from({ length: 700 }, (_, line) => `+  const value${line} = "${line}";`).join('\n')}\n+  // the last line\n`;
const DIFF = { n: 3, name: 'login-fix.patch', type: 'text/plain', size: PATCH.length };
const ANSWER = { ...ENTRY, kind: 'answer', quoted: null, answerFirst: null, answers: 'Can you send me the patch?', text: 'The login page failed because the session expired. The patch is attached.' };
const withFiles = (kept: readonly object[], left: readonly object[] = []) => ({ files: kept.length + left.length, attachments: { state: 'ready', kept, left } });
const STATES = [
  { name: 'picture', entry: { ...withFiles([SHOT]), service: 'slack' }, button: 'Send with 1 file' },
  // These two entries are of Google Chat.
  { name: 'long-patch', entry: withFiles([{ ...DIFF, size: LONG_PATCH.length }]), button: 'Send with 1 file' },
  { name: 'patch', entry: withFiles([DIFF]), button: 'Send with 1 file' },
  { name: 'refused', entry: withFiles([], [{ name: '.env', why: 'it may hold a key, a password or a sign-in' }, { name: 'login-page.png', why: 'it is larger than 5 MB' }]), button: 'Send' },
  // PAN-8329: one file for each way out.
  {
    name: 'links', button: 'Send with 4 files',
    entry: withFiles([
      { ...SHOT, link: 'binary' }, DIFF, { n: 2, name: 'server-output-of-the-failed-login.log', type: 'application/octet-stream', size: 64_000, link: 'text' },
      { n: 4, name: 'login-page-with-all-its-pictures-and-styles.zip', type: 'application/octet-stream', size: 1_258_291, link: 'binary' },
    ]),
  },
  {
    name: 'not-sent', button: 'Send with 2 files',
    entry: {
      ...withFiles([SHOT, DIFF]), service: 'slack',
      lastError: 'Not sent: Overdeck may not send files in this Slack workspace yet. Press Install Slack again in Settings → Anywhere → Integrations. Try again, or press Send without the files.',
    },
  },
];

for (const { width, phone } of [{ width: 1440, phone: false }, { width: 390, phone: true }]) {
  test(`an answer with files at ${width} px`, async ({ browser }) => {
    for (const { name, entry, button } of STATES) {
      const feed = { entries: [{ ...ANSWER, ...entry }], decided: [], othersCanWrite: true, noticeSeen: true };
      const { page, sent } = await open(browser, phone ? '/m?tab=to-approve' : '/', { width, height: 1300 }, phone, feed);
      await page.route('**/api/to-approve/*/files/3', (route) => route.fulfill({ body: name === 'long-patch' ? LONG_PATCH : PATCH, contentType: 'application/octet-stream' }));
      if (!phone) await page.getByTestId('to-approve-indicator').click();
      const card = page.getByTestId('to-approve-card');
      await expect(card.getByRole('button', { name: button, exact: true })).toBeVisible();
      await expect(card.getByText('Loading…')).toHaveCount(0);
      if (name === 'patch') {
        await expect(card.getByText('return renew(session)')).toBeVisible();
        await expect(card.getByText('Goes out as text: a message with its whole content.')).toBeVisible();
      }
      if (name === 'links') {
        await expect(card.getByText('Goes out as a download link.')).toHaveCount(3);
        await expect(card.getByText('Overdeck did not check it for keys and passwords.')).toHaveCount(2);
        await expect.poll(() => card.getByRole('img').evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1200);
      }
      if (name === 'long-patch') {
        await card.getByRole('button', { name: 'Show all of login-fix.patch' }).click();
        const text = card.getByText('// the last line');
        await text.evaluate((element) => element.scrollTo(0, element.scrollHeight));
        await expect.poll(() => text.evaluate((element) => element.scrollTop > 0 && element.scrollTop + element.clientHeight >= element.scrollHeight - 1)).toBe(true);
        await expect(card.getByText('Without the files, the answer ends with: Not sent with this answer: login-fix.patch.')).toBeVisible();
      }
      if (name === 'picture') await expect.poll(() => card.getByRole('img').evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1200);
      // Nothing is cut at the side, and no button lies over another.
      expect(await fitsThePage(page)).toBe(true);
      expect(await card.evaluate((element) => [element, ...element.querySelectorAll('button, p, li')].filter((one) => one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== 'inline').map((one) => one.textContent))).toEqual([]);
      const last = card.getByRole('button').last();
      await last.scrollIntoViewIfNeeded();
      // The phone app starts with its logo over the page.
      await expect.poll(() => last.evaluate((element) => {
        const { x, y, width: wide, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(x + wide / 2, y + height / 2));
      })).toBe(true);
      // The desktop list scrolls inside; the picture shows the whole card.
      await card.evaluate((element) => {
        for (let box = element.parentElement; box !== null && box !== document.body; box = box.parentElement) box.style.maxHeight = 'none';
      });
      await card.screenshot({ path: `${SHOT_DIR}/pan-8250-${name}-${width}.png` });
      if (name === 'links') {
        await card.getByRole('button', { name: button, exact: true }).click();
        await expect.poll(() => sent).toEqual([{ revision: 1, withFiles: true, linksShown: true }]);
      }
      if (name === 'not-sent') {
        await expect(card.getByRole('button', { name: button, exact: true })).toBeEnabled();
        await card.getByRole('button', { name: 'Send without the files' }).click();
        await expect.poll(() => sent).toEqual([{ revision: 1, withoutFiles: true }]);
      }
      await page.context().close();
    }
  });
}

// PAN-8348: a message that a conversation prepared, with a file, in the place of one that could not be sent.
const PREPARED = {
  ...ENTRY, ...withFiles([DIFF], [{ name: 'login-page.png', why: 'it is larger than 5 MB' }]),
  kind: 'answer', quoted: null, answerFirst: null, text: 'Here is the patch for the login page that I promised this morning.',
  target: { ...TARGET, projectKey: null, conversation: 'otter', conversationTitle: 'Fix the login page after the session expired' },
  prepared: { to: { writer: 'Mia', at: new Date(Date.now() - 7_200_000).toISOString() }, replaced: { trouble: 'Google Chat did not answer in time. Look into the space before you try again.' } },
};
const REPLACED = { ...FEED.decided[0], kind: 'answer', prepared: true, status: 'withdrawn', editedText: null };

for (const { width, phone } of [{ width: 1440, phone: false }, { width: 390, phone: true }]) {
  test(`a message that a conversation prepared at ${width} px`, async ({ browser }) => {
    const feed = { entries: [PREPARED], decided: [REPLACED], othersCanWrite: false, noticeSeen: false };
    const { page, sent } = await open(browser, phone ? '/m?tab=to-approve' : '/', { width, height: 1300 }, phone, feed);
    await page.route('**/api/to-approve/*/files/3', (route) => route.fulfill({ body: PATCH, contentType: 'application/octet-stream' }));
    if (!phone) await page.getByTestId('to-approve-indicator').click();
    const card = page.getByTestId('to-approve-card');
    await expect(card.getByRole('heading')).toHaveText('Message from Fix the login page after the session expired');
    await expect(card).toContainText('It goes into the thread of Mia’s message (2h ago). Everybody in the space can read it once you send it.');
    await expect(card).toContainText('The last try to send that one ended with: Google Chat did not answer in time.');
    await expect(card.getByText('return renew(session)')).toBeVisible();
    await expect(page.getByTestId('to-approve-notice')).toHaveCount(0);
    expect(await fitsThePage(page)).toBe(true);
    expect(await card.evaluate((element) => [element, ...element.querySelectorAll('button, p, li')].filter((one) => one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== 'inline').map((one) => one.textContent))).toEqual([]);
    await page.getByText('Decided (1)').click();
    await expect(page.getByTestId('to-approve-decided-row')).toContainText('Replaced by a newer message · Message from your conversation · Slack');
    await card.evaluate((element) => {
      for (let box = element.parentElement; box !== null && box !== document.body; box = box.parentElement) box.style.maxHeight = 'none';
    });
    await card.screenshot({ path: `${SHOT_DIR}/pan-8348-prepared-${width}.png` });
    await card.getByRole('button', { name: 'Send with 1 file', exact: true }).click();
    await expect.poll(() => sent).toEqual([{ revision: 1, withFiles: true }]);
    await page.context().close();
  });
}
