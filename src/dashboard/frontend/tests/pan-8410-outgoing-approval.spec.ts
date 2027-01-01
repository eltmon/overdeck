/**
 * PAN-8410: messages of Overdeck that go out by themselves, on the desktop and on the phone, on an isolated dashboard
 * with a fake list that changes as the gate does. `npm run build` first: the fixture serves the built frontend. Every
 * page checks that nothing is wider than the page.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8410';
const NAME = 'Mia Wilhelmina van der Meulen';
const MIA = { id: 'U0MIA', name: NAME };
const LIMIT = `Within an hour, 6 messages for ${NAME} went out by themselves or count now, so it waits for you.`;
const TARGET = {
  issueId: null, conversation: 'otter', projectKey: 'web', projects: [], issueTitle: null, issueUrl: null, conversationTitle: 'Budget for the launch', projectName: 'Website',
  ended: false, model: 'claude-opus-5-6', plan: 'Claude Max',
};
type Automatic = { rule: { id: string; seconds: number } | null; countdown: { endsAt: string; seconds: number } | null; stopped: 'owner' | null };
const NO_RULE: Automatic = { rule: null, countdown: null, stopped: null };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const entry = (id: string, more: object) => ({
  id, kind: 'answer', service: 'slack', status: 'waiting', revision: 1, writerId: MIA.id, writerName: NAME, placeLabel: '#web', text: '', quoted: null, thread: null,
  files: 0, repeats: 1, arrivedAt: ago(2), target: TARGET, answerFirst: null, answers: null, lastError: null, automatic: NO_RULE, outgoing: { person: MIA, waits: null as string | null }, ...more,
});
const file = (name: string, size: number) => ({ files: 1, attachments: { state: 'ready', kept: [{ n: 1, name, type: 'text/csv', size }], left: [] } });
const RULE_OF_MIA = { id: 'p-1', service: 'slack', writerId: MIA.id, writerName: NAME, seconds: 30, since: ago(60 * 24 * 3) };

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
  const feed = {
    entries: [
      entry('m-1', { text: 'Here is the budget for the launch. The total is 48,200 euros.', answers: 'Can you send me the budget?', ...file('budget.csv', 2_048) }),
      entry('m-2', { text: 'The numbers of March are in now.', prepared: { to: { writer: NAME, at: ago(180) } } }),
      entry('m-3', { text: 'The export is done.', writerName: 'Ed', prepared: { to: null }, automatic: undefined, outgoing: { person: null, waits: 'It starts a new message, and nobody can be sure whom it is for, so it waits for you.' } }),
    ],
    decided: [{
      id: 'm-0', kind: 'answer', service: 'slack', status: 'sent', writerId: MIA.id, writerName: NAME, placeLabel: '#web', text: 'Here is the list of guests.',
      arrivedAt: ago(20), endedAt: ago(19), editedText: null, reason: null, automaticAfter: 30, files: { passedOn: ['guests.csv'], left: [] },
    }],
    othersCanWrite: true, noticeSeen: true, people: [RULE_OF_MIA] as object[], recipients: [] as Array<{ id: string; seconds: number }>, paused: false,
  };
  const forMia = () => feed.entries.filter(({ outgoing }) => outgoing.person !== null);
  /** What the gate does with every change: one after the other, oldest first, and the last one is above the limit. */
  const apply = () => {
    const [rule] = feed.recipients;
    forMia().forEach((one, index) => {
      const seconds = (rule?.seconds ?? 0) * (index + 1);
      const isOver = one.outgoing.waits !== null;
      one.automatic = rule === undefined ? NO_RULE : {
        rule: { id: rule.id, seconds: rule.seconds }, stopped: one.automatic.stopped,
        countdown: feed.paused || isOver || one.automatic.stopped ? null : one.automatic.countdown ?? { endsAt: new Date(Date.now() + seconds * 1_000).toISOString(), seconds },
      };
    });
  };
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'csrf-1' } }));
  await page.route('**/api/to-approve', (route) => route.fulfill({ json: feed }));
  await page.route('**/api/to-approve/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.includes('/files/')) return route.fulfill({ body: 'item,euros\nroom,12000\nfood,36200\n', contentType: 'application/octet-stream' });
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sent.push({ path: pathname, body });
    if (pathname.endsWith('/automatic')) {
      feed.recipients = [{ id: 'o-1', service: 'slack', personId: MIA.id, personName: NAME, placeLabel: '#web', seconds: body['seconds'] as number, since: new Date().toISOString() } as never];
    } else if (pathname.endsWith('/hold')) {
      const one = feed.entries.find(({ id }) => pathname.includes(`/${id}/`))!;
      one.automatic = { ...one.automatic, countdown: null, stopped: 'owner' };
    } else if (pathname.endsWith('/people')) {
      if (typeof body['paused'] === 'boolean') feed.paused = body['paused'];
      else if (body['remove']) feed.recipients = feed.recipients.filter(({ id }) => id !== body['id']);
    }
    apply();
    return route.fulfill({ json: { people: feed.people, recipients: feed.recipients, paused: feed.paused } });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}${path}`);
  return { page, sent, feed, apply };
}

const fitsThePage = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const { name, width, phone } of [{ name: 'desktop', width: 1440, phone: false }, { name: 'phone', width: 390, phone: true }]) {
  const list = phone ? '/m?tab=to-approve' : '/';
  const showList = async (page: Page) => { if (!phone) await page.getByTestId('to-approve-indicator').click(); };
  const shot = async (page: Page, what: string) => {
    expect(await fitsThePage(page)).toBe(true);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-${what}.png` });
  };

  test(`${name} at ${width} px: the card before, counting and waiting, and Decided`, async ({ browser }) => {
    const { page, sent, feed, apply } = await open(browser, list, width, phone);
    await showList(page);
    const first = page.locator('[data-entry-id="m-1"]');
    const second = page.locator('[data-entry-id="m-2"]');
    const fresh = page.locator('[data-entry-id="m-3"]');
    const box = first.getByRole('checkbox', { name: /^Send Overdeck’s messages for/ });
    await expect(first.getByText(`Everybody in #web can read them, not only ${NAME}.`)).toBeVisible();
    await expect(box).not.toBeChecked();
    await expect(fresh.getByTestId('to-approve-outgoing')).toHaveText('It starts a new message, and nobody can be sure whom it is for, so it waits for you.');
    await expect(fresh.getByRole('checkbox', { name: /automatically/ })).toHaveCount(0);
    // Nothing covers the page any more, such as the start screen of the phone.
    await box.click({ trial: true });
    await first.evaluate((card) => card.scrollIntoView({ block: 'center' }));
    await shot(page, 'before');

    await box.click();
    await expect(first.getByTestId('to-approve-countdown')).toHaveText(/^Goes out in \d+ seconds\.$/);
    await expect(page.getByTestId('to-approve-automatic-summary')).toHaveText(/^2 messages go out automatically, the next one in \d+ seconds\.$/);
    for (const label of ['Send now', 'Send without the files', 'Edit', 'Do not send', 'Wait for me']) await expect(first.getByRole('button', { name: label })).toBeVisible();
    if (phone) for (const button of await first.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await first.evaluate((card) => card.scrollIntoView({ block: 'center' }));
    await shot(page, 'counting');

    feed.entries[1]!.outgoing.waits = LIMIT;
    feed.entries[1]!.automatic.countdown = null;
    apply();
    await first.getByRole('button', { name: 'Wait for me' }).click();
    await expect(first.getByText('You stopped the countdown. This message waits for you.')).toBeVisible();
    await expect(second.getByText(LIMIT)).toBeVisible();
    await expect(page.getByTestId('to-approve-countdown')).toHaveCount(0);
    await second.scrollIntoViewIfNeeded();
    await shot(page, 'waiting');

    await page.getByText('Decided (1)').click();
    const decided = page.getByTestId('to-approve-decided-row');
    await expect(decided).toContainText('Sent automatically after 30 s');
    await expect(decided).toContainText('Sent: guests.csv');
    await decided.scrollIntoViewIfNeeded();
    await shot(page, 'decided');
    expect(sent).toEqual([
      { path: '/api/to-approve/m-1/automatic', body: { seconds: 30 } },
      { path: '/api/to-approve/m-1/hold', body: { revision: 1 } },
    ]);
    await page.context().close();
  });

  // The check of the interface "outgoing feed".
  test(`${name} at ${width} px: Settings has both lists, Pause all and Remove`, async ({ browser }) => {
    const { page, sent } = await open(browser, list, width, phone);
    await showList(page);
    await page.locator('[data-entry-id="m-1"]').getByRole('checkbox', { name: /^Send Overdeck’s messages for/ }).click();
    await expect(page.getByTestId('to-approve-countdown')).toHaveCount(2);

    const showSettings = async () => {
      await page.goto(`${dashboard.baseUrl}/settings#anywhere-automatic-approval`);
      await page.locator('#anywhere-automatic-approval').getByTestId('automatic-person').first().scrollIntoViewIfNeeded();
    };
    await showSettings();
    const panel = page.locator('#anywhere-automatic-approval');
    const out = panel.getByRole('list', { name: 'Overdeck’s messages go out to them' });
    await expect(panel.getByRole('list', { name: 'Their messages go on to Overdeck' }).getByTestId('automatic-person')).toContainText(NAME);
    await expect(out.getByTestId('automatic-person')).toContainText(`${NAME} · Slack · #web`);
    await panel.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await shot(page, 'settings');

    await panel.getByRole('button', { name: 'Pause all' }).click();
    await expect(panel.getByRole('button', { name: 'Resume' })).toBeVisible();
    await shot(page, 'settings-paused');
    await panel.getByRole('button', { name: 'Resume' }).click();
    await expect(panel.getByRole('button', { name: 'Pause all' })).toBeVisible();

    await out.getByRole('button', { name: `Remove ${NAME} in #web` }).click();
    await expect(panel.getByText('No messages go out automatically. Switch it on at a message for that person in To approve.')).toBeVisible();
    await expect(panel.getByTestId('automatic-person')).toHaveCount(1);
    await page.goto(`${dashboard.baseUrl}${list}`);
    await showList(page);
    await expect(page.locator('[data-entry-id="m-1"]').getByRole('checkbox', { name: /^Send Overdeck’s messages for/ })).not.toBeChecked();
    await expect(page.getByTestId('to-approve-countdown')).toHaveCount(0);
    expect(sent.map(({ body }) => body)).toEqual([{ seconds: 30 }, { paused: true }, { paused: false }, { id: 'o-1', remove: true }]);
    await page.context().close();
  });
}
