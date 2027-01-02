/**
 * PAN-8465: the setting "Show me Overdeck's messages before they go out" and the sentence on a card that waits from
 * before, on the desktop and on the phone, on an isolated dashboard with a fake list. `npm run build` first: the
 * fixture serves the built frontend.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8465';
const LABEL = 'Show me Overdeck’s messages before they go out';
const MIA = { id: 'U0MIA', name: 'Mia van der Meulen' };
const TARGET = {
  issueId: null, conversation: 'otter', projectKey: 'web', projects: [], issueTitle: null, issueUrl: null, conversationTitle: 'Budget for the launch', projectName: 'Website',
  ended: false, model: 'claude-opus-5-6', plan: 'Claude Max',
};
const FROM_BEFORE = {
  id: 'm-1', kind: 'answer', service: 'slack', status: 'waiting', revision: 1, writerId: MIA.id, writerName: MIA.name, placeLabel: '#web', text: 'The numbers of March are in now.',
  quoted: null, thread: null, files: 0, repeats: 1, arrivedAt: new Date(Date.now() - 120_000).toISOString(), target: TARGET, answerFirst: null, answers: null, lastError: null,
  prepared: { to: null }, outgoing: { person: MIA, waits: null }, newOnesGoOut: true,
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

async function open(browser: Browser, path: string, width: number, phone: boolean) {
  const context = await browser.newContext({ viewport: { width, height: 1000 }, hasTouch: phone, isMobile: phone });
  const page = await context.newPage();
  const sent: Array<Record<string, unknown>> = [];
  const feed = { entries: [FROM_BEFORE], decided: [], othersCanWrite: true, noticeSeen: true, people: [], recipients: [], paused: false, showFirst: false };
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'csrf-1' } }));
  await page.route('**/api/to-approve', (route) => route.fulfill({ json: feed }));
  await page.route('**/api/to-approve/people', (route) => {
    const body = route.request().postDataJSON() as { showFirst: boolean };
    sent.push(body);
    feed.showFirst = body.showFirst;
    return route.fulfill({ json: { people: [], recipients: [], paused: false, showFirst: feed.showFirst } });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}${path}`);
  return { page, sent };
}

const fitsThePage = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const { name, width, phone } of [{ name: 'desktop', width: 1440, phone: false }, { name: 'phone', width: 390, phone: true }]) {
  test(`${name} at ${width} px: the setting is off and is saved with a click`, async ({ browser }) => {
    const { page, sent } = await open(browser, '/settings#anywhere-automatic-approval', width, phone);
    const panel = page.locator('#anywhere-automatic-approval');
    const setting = panel.getByRole('switch', { name: LABEL });
    const second = panel.getByRole('region', { name: 'Overdeck’s messages go out to them' });
    // The first page of a fresh dashboard: a slow machine takes longer than 5 s to show it (PAN-8498).
    await expect(setting).toHaveAttribute('aria-checked', 'false', { timeout: 30_000 });
    await expect(panel.getByText(/goes out at once, with its files/)).toBeVisible();
    await expect(second).toHaveCount(0);
    await panel.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    expect(await fitsThePage(page)).toBe(true);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-settings-off.png` });

    await setting.click();
    await expect(setting).toHaveAttribute('aria-checked', 'true');
    await expect(second).toBeVisible();
    expect(sent).toEqual([{ showFirst: true }]);
    expect(await fitsThePage(page)).toBe(true);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-settings-on.png` });
    await page.context().close();
  });

  test(`${name} at ${width} px: a card from before says that new ones go out by themselves`, async ({ browser }) => {
    const { page } = await open(browser, phone ? '/m?tab=to-approve' : '/', width, phone);
    if (!phone) await page.getByTestId('to-approve-indicator').click();
    const card = page.locator('[data-entry-id="m-1"]');
    await expect(card.getByTestId('to-approve-new-ones')).toHaveText('New messages like this go out by themselves. This one waits from before.');
    await expect(page.getByText('Messages of other people, and answers that you asked to see first.', { exact: false }).first()).toBeVisible();
    // Nothing covers the page any more, such as the start screen of the phone.
    await card.getByRole('button', { name: 'Edit' }).click({ trial: true });
    await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    expect(await fitsThePage(page)).toBe(true);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-card.png` });
    await page.context().close();
  });
}
