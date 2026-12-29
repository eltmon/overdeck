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
    ENTRY,
    { ...ENTRY, id: 'm-2', service: 'slack', writerName: 'Tom', placeLabel: '#dev', text: 'Why is CI red?', quoted: null, target: { ...TARGET, projectKey: null, projectName: null, projects: [{ key: 'web', name: 'Website' }] } },
    { ...ENTRY, id: 'm-3', kind: 'answer', text: 'The login page failed because the session expired.', quoted: null, answerFirst: null, answers: 'Why does the login fail?' },
  ],
  decided: [{
    id: 'm-0', kind: 'message', service: 'slack', status: 'sent', writerId: 'U2', writerName: 'Mia', placeLabel: '#dev', text: 'the first text',
    arrivedAt: ENTRY.arrivedAt, endedAt: ENTRY.arrivedAt, editedText: 'the edited text', reason: null,
  }],
  othersCanWrite: true, noticeSeen: false,
};

test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
});

async function open(browser: Browser, path: string, viewport: { width: number; height: number }, phone: boolean): Promise<{ page: Page; sent: unknown[] }> {
  const context = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone });
  const page = await context.newPage();
  const sent: unknown[] = [];
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'csrf-1' } }));
  await page.route('**/api/to-approve', (route) => route.fulfill({ json: FEED }));
  await page.route('**/api/to-approve/*/approve', (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { status: 'sent', nothingStarted: null } });
  });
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
