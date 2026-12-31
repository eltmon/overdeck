/**
 * PAN-8246: automatic approval after a countdown, on the desktop, on the phone and in Settings, on an isolated
 * dashboard with a fake list that changes as the gate does. `npm run build` first: the fixture serves the built
 * frontend. Every page checks that nothing is wider than the page.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8246';
const NAME = 'Mia Wilhelmina van der Meulen-Rosenkranz';
const TARGET = {
  issueId: null, conversation: null, projectKey: 'web', projects: [], issueTitle: null, issueUrl: null, conversationTitle: null, projectName: 'Website',
  ended: false, model: 'claude-opus-5-6', plan: 'Claude Max',
};
type Automatic = { rule: { id: string; seconds: number } | null; countdown: { endsAt: string; seconds: number } | null; stopped: 'owner' | null };
const message = (id: string, text: string) => ({
  id, kind: 'message', service: 'slack', status: 'waiting', revision: 1, writerId: 'U0MIA', writerName: NAME, placeLabel: '#web', text, quoted: null, thread: null,
  files: 0, repeats: 1, arrivedAt: new Date(Date.now() - 120_000).toISOString(), target: TARGET, answerFirst: false, answers: null, lastError: null,
  automatic: { rule: null, countdown: null, stopped: null } as Automatic,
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

async function open(browser: Browser, path: string, viewport: { width: number; height: number }, phone = false) {
  const context = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone });
  const page = await context.newPage();
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  const feed = {
    entries: [message('m-1', 'Please fix the login page.'), message('m-2', 'Why is CI red?')],
    decided: [{
      id: 'm-0', kind: 'message', service: 'slack', status: 'sent', writerId: 'U0MIA', writerName: NAME, placeLabel: '#web', text: 'Is the export done?',
      arrivedAt: new Date(Date.now() - 300_000).toISOString(), endedAt: new Date(Date.now() - 240_000).toISOString(), editedText: null, reason: null, automaticAfter: 30,
    }],
    othersCanWrite: true, noticeSeen: true, people: [] as object[], paused: false,
  };
  /** One after the other, oldest first. */
  const count = (seconds: number) => feed.entries.forEach((entry, index) => {
    const length = seconds * (index + 1);
    entry.automatic = { rule: { id: 'p-1', seconds }, countdown: { endsAt: new Date(Date.now() + length * 1_000).toISOString(), seconds: length }, stopped: null };
  });
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'csrf-1' } }));
  await page.route('**/api/to-approve', (route) => route.fulfill({ json: feed }));
  await page.route('**/api/to-approve/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sent.push({ path, body });
    if (path.endsWith('/automatic')) {
      feed.people = [{ id: 'p-1', service: 'slack', writerId: 'U0MIA', writerName: NAME, seconds: body['seconds'], since: new Date().toISOString() }];
      count(body['seconds'] as number);
    } else if (path.endsWith('/hold')) {
      const entry = feed.entries.find(({ id }) => path.includes(`/${id}/`))!;
      entry.automatic = { ...entry.automatic, countdown: null, stopped: 'owner' };
    } else if (path.endsWith('/people') && typeof body['paused'] === 'boolean') {
      feed.paused = body['paused'];
      if (feed.paused) for (const entry of feed.entries) entry.automatic = { ...entry.automatic, countdown: null };
      else count(30);
    }
    return route.fulfill({ json: { people: feed.people, paused: feed.paused } });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}${path}`);
  return { page, sent };
}

const fitsThePage = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const secondsOf = async (page: Page): Promise<number> => Number(/in (\d+) seconds/.exec(await page.locator('[data-entry-id="m-1"]').getByTestId('to-approve-countdown').innerText())?.[1]);

for (const { name, width, phone, path } of [
  { name: 'desktop', width: 1440, phone: false, path: '/' },
  { name: 'phone', width: 390, phone: true, path: '/m?tab=to-approve' },
]) {
  test(`${name} at ${width} px: switched on, the seconds fall, and Wait for me stops one`, async ({ browser }) => {
    const { page, sent } = await open(browser, path, { width, height: 900 }, phone);
    if (!phone) await page.getByTestId('to-approve-indicator').click();
    const first = page.locator('[data-entry-id="m-1"]');
    const second = page.locator('[data-entry-id="m-2"]');
    await expect(first.getByText(`Only this account of ${NAME} in Slack, in every place there. Not somebody else with the same name.`)).toBeVisible();
    expect(await fitsThePage(page)).toBe(true);
    const box = first.getByRole('checkbox', { name: /^Approve messages of/ });
    // Nothing covers the page any more, such as the start screen of the phone.
    await box.click({ trial: true });
    await page.screenshot({ path: `${SHOT_DIR}/${name}-before.png` });

    await box.click();
    // Now the line of the countdown is there, so nothing moves between the two measurements.
    await expect(first.getByTestId('to-approve-countdown')).toBeVisible();
    // The long name wraps beside the box, not under it.
    const [tick, words] = [await box.boundingBox(), await first.getByText(/^Approve messages of .* 30 seconds$/).boundingBox()];
    expect(words!.x).toBeGreaterThan(tick!.x + tick!.width);
    expect(words!.y).toBeLessThan(tick!.y + tick!.height);
    await expect(page.getByTestId('to-approve-automatic-summary')).toHaveText(/^2 messages go on automatically, the next one in \d+ seconds\.$/);
    const started = await secondsOf(page);
    expect(started).toBeGreaterThan(20);
    await expect.poll(() => secondsOf(page)).toBeLessThan(started - 1);
    expect(await fitsThePage(page)).toBe(true);
    if (phone) for (const button of await first.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-counting.png` });

    await first.getByRole('button', { name: 'Wait for me' }).click();
    await expect(first.getByText('You stopped the countdown. This message waits for you.')).toBeVisible();
    await expect(first.getByTestId('to-approve-countdown')).toHaveCount(0);
    await expect(second.getByTestId('to-approve-countdown')).toBeVisible();
    await page.getByText('Decided (1)').click();
    await expect(page.getByText('Approved automatically after 30 s')).toBeVisible();
    await page.screenshot({ path: `${SHOT_DIR}/${name}-stopped.png` });
    expect(await fitsThePage(page)).toBe(true);
    expect(sent).toEqual([
      { path: '/api/to-approve/m-1/automatic', body: { seconds: 30 } },
      { path: '/api/to-approve/m-1/hold', body: { revision: 1 } },
    ]);
    await page.context().close();
  });
}

test('Settings at 1440 px: the person, and Pause all', async ({ browser }) => {
  const { page, sent } = await open(browser, '/', { width: 1440, height: 900 });
  await page.getByTestId('to-approve-indicator').click();
  await page.locator('[data-entry-id="m-1"]').getByRole('checkbox', { name: /^Approve messages of/ }).click();
  await expect(page.getByTestId('to-approve-countdown')).toHaveCount(2);
  await page.goto(`${dashboard.baseUrl}/settings#anywhere-automatic-approval`);
  const panel = page.locator('#anywhere-automatic-approval');
  await expect(panel.getByTestId('automatic-person')).toContainText(NAME);
  await expect(panel.getByTestId('automatic-person')).toContainText('U0MIA');
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOT_DIR}/settings.png` });
  await panel.getByRole('button', { name: 'Pause all' }).click();
  await expect(panel.getByRole('button', { name: 'Resume' })).toBeVisible();
  await page.getByTestId('to-approve-indicator').click();
  await expect(page.getByTestId('to-approve-panel').getByText(/Automatic approval is paused/)).toHaveCount(2);
  await expect(page.getByTestId('to-approve-countdown')).toHaveCount(0);
  await page.screenshot({ path: `${SHOT_DIR}/settings-paused.png` });
  expect(await fitsThePage(page)).toBe(true);
  expect(sent.map(({ body }) => body)).toEqual([{ seconds: 30 }, { paused: true }]);
  await page.context().close();
});
