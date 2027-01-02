/**
 * PAN-8477: the switch that lets a person in a connected chat place ask for work, on the desktop and on the phone, on an
 * isolated dashboard with a fake list that changes as the gate does. `npm run build` first: the fixture serves the built
 * frontend. The name and the place are long, and nothing may be wider than the page.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8477';
const NAME = 'Mia Wilhelmina van der Meulen-Oosterhuis of the release group';
const PLACE = '#launch-of-the-new-website-and-everything-that-belongs-to-it-in-2027';
const LABEL = `Overdeck may start work that ${NAME} asks for in ${PLACE}`;
const KEY = '5f0c2b54-6a0e-4a7e-9a77-0a3b8c0f1d2e|U0MIA';
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const entry = (id: string, more: object) => ({
  id, kind: 'message', service: 'slack', status: 'waiting', revision: 1, writerId: 'U0MIA', writerName: NAME, placeLabel: PLACE, text: 'Please add a dark mode to the page.', quoted: null, thread: null,
  files: 0, repeats: 1, arrivedAt: ago(2), answerFirst: false, answers: null, lastError: null, automatic: { rule: null, countdown: null, stopped: null },
  target: {
    issueId: null, conversation: 'otter', projectKey: null, projects: [], issueTitle: null, issueUrl: null, conversationTitle: 'The new website', projectName: 'Website',
    ended: false, model: 'claude-opus-5-6', plan: 'Claude Max',
  },
  ...more,
});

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
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  let since: string | null = null;
  const feed = () => ({
    entries: [entry('m-1', { work: { key: KEY, placeLabel: PLACE, on: since !== null } }), entry('m-2', { text: 'Why is CI red?' })],
    decided: [], othersCanWrite: true, noticeSeen: true, people: [], recipients: [], paused: false, showFirst: false,
    askers: [
      { key: 'other|U0BEN', service: 'google-chat', personId: 'users/112233445566778899001', personName: null, placeLabel: 'Team', since: null },
      { key: KEY, service: 'slack', personId: 'U0MIA', personName: NAME, placeLabel: PLACE, since },
    ],
  });
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'csrf-1' } }));
  await page.route('**/api/to-approve', (route) => route.fulfill({ json: feed() }));
  await page.route('**/api/to-approve/people', (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sent.push({ path: new URL(route.request().url()).pathname, body });
    if (body['asker'] === KEY) since = body['mayStartWork'] ? new Date().toISOString() : null;
    return route.fulfill({ json: feed() });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}${path}`);
  return { page, sent };
}

for (const { name, width, phone } of [{ name: 'desktop', width: 1440, phone: false }, { name: 'phone', width: 390, phone: true }]) {
  const shot = async (page: Page, what: string) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-${what}.png` });
  };

  test(`${name} at ${width} px: the box on the card, then the same switch in Settings`, async ({ browser }) => {
    const { page, sent } = await open(browser, phone ? '/m?tab=to-approve' : '/', width, phone);
    if (!phone) await page.getByTestId('to-approve-indicator').click();
    const card = page.locator('[data-entry-id="m-1"]');
    const box = card.getByRole('checkbox', { name: LABEL });
    await expect(box).not.toBeChecked();
    await expect(page.locator('[data-entry-id="m-2"]').getByTestId('to-approve-work')).toHaveCount(0);
    // Nothing covers the page any more, such as the start screen of the phone.
    await box.click({ trial: true });
    await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await shot(page, 'card-off');
    if (phone) expect((await card.getByText(LABEL).locator('..').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await box.focus();
    await page.keyboard.press('Space');
    await expect(box).toBeChecked();
    await expect(card.getByRole('checkbox', { name: /^Approve messages of/ })).not.toBeChecked();
    await shot(page, 'card-on');

    await page.goto(`${dashboard.baseUrl}/settings#anywhere-automatic-approval`);
    const list = page.locator('#anywhere-automatic-approval').getByRole('list', { name: 'They may ask for work' });
    const toggle = list.getByRole('switch', { name: LABEL });
    await expect(list.getByTestId('work-person')).toHaveCount(2);
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await list.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    // The list scrolls inside the page too, so its own width counts.
    expect(await list.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await shot(page, 'settings-on');
    await toggle.focus();
    await page.keyboard.press('Space');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await shot(page, 'settings-off');
    expect(sent).toEqual([true, false].map((mayStartWork) => ({ path: '/api/to-approve/people', body: { asker: KEY, mayStartWork } })));
    await page.context().close();
  });
}
