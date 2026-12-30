/**
 * PAN-7895: from the notice "People to allow" to one allowed person, in a real browser.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's live
 * dashboard on :3011), whose browser is a root session. `npm run build` first: the fixture serves the
 * built frontend from `dist`. One fake stands for overdeck.ai and for the stored notices, and it keeps
 * its state, so a reload reads what the page did. Every test has its own browser context.
 */
import { expect, test, type Browser, type BrowserContext, type Page, type Route } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { fakeNeedsYouFeeds } from './fixtures/needs-you-feeds.js';

test.setTimeout(120_000);

const INSTALL = '1001';
const CHAT_PATH = `/api/anywhere/integrations/google-chat/${INSTALL}`;
const TEAM = { provider: 'google-chat', workspaceId: INSTALL, place: 'AAAA' };
const LINK = `/settings?add-people=google-chat&install=${INSTALL}&place=AAAA#anywhere-integrations`;

interface Person { readonly id: string; readonly name: string }
const ADA: Person = { id: '1001', name: 'Ada Lovelace' };
const BO: Person = { id: '1002', name: 'Bo Diddley' };
/** In another space of the same connection, so never in the list of Team. */
const CY: Person = { id: '1003', name: 'Cy Twombly' };

/** overdeck.ai and this machine's stored notices, as far as the page can see them. */
class Backend {
  people: Person[] = [];
  open = true;
  membersFail = false;
  readonly edits: unknown[] = [];
  readonly unexpected: string[] = [];

  places() {
    return { places: this.open ? [{ ...TEAM, label: 'Team', offeredAt: '2026-12-29T12:00:00.000Z' }] : [] };
  }

  installs() {
    return [{
      provider: 'google-chat', workspaceId: INSTALL, workspaceName: ADA.name, environmentId: 'env-this', status: 'active',
      installedAt: Date.parse('2026-12-26T12:00:00.000Z'), installer: ADA, allowlist: this.people, target: { thisMachine: true, label: 'desk' },
    }];
  }

  async answer(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const call = `${request.method()} ${url.pathname}`;
    const members = (people: readonly Person[]) => people.map((person) => ({ ...person, displayName: person.name }));
    switch (call) {
      case 'GET /api/anywhere/integrations':
        return route.fulfill({
          json: {
            directory: { signedIn: true, state: 'online' }, environmentId: 'env-this', installs: this.installs(), installsError: null, requests: [],
            delegation: { linear: false, slack: false, googleChat: true }, jiraSignIn: 'unavailable', jiraBindings: null,
          },
        });
      case `GET ${CHAT_PATH}/members`:
        if (this.membersFail) return route.fulfill({ status: 502, json: { error: 'Google Chat did not answer. Try again.' } });
        return url.searchParams.get('place') === TEAM.place
          ? route.fulfill({ json: { members: members([ADA, BO]), truncated: false, place: { id: TEAM.place, name: 'Team' } } })
          : route.fulfill({ json: { members: members([ADA, BO, CY]), truncated: false } });
      case `POST ${CHAT_PATH}/allowlist`: {
        const body = request.postDataJSON() as { add?: Person[] };
        this.edits.push(body);
        this.people = [...this.people, ...(body.add ?? [])];
        return route.fulfill({ json: { installs: this.installs() } });
      }
      case 'GET /api/anywhere/chat-places':
        return route.fulfill({ json: this.places() });
      case 'POST /api/anywhere/chat-places/done':
        expect(request.postDataJSON()).toEqual(TEAM);
        this.open = false;
        return route.fulfill({ json: { ok: true } });
      default:
        this.unexpected.push(call);
        return route.fulfill({ status: 404, json: { error: 'not in this fixture' } });
    }
  }
}

let dashboard: IsolatedDashboard;
let context: BrowserContext | undefined;

test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async () => {
  await context?.close();
  context = undefined;
});

async function openPage(browser: Browser, backend: Backend, path: string): Promise<Page> {
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await fakeNeedsYouFeeds(page, { chatPlaces: backend.places() });
  // Registered last, so these win over the fixed bodies above.
  await page.route(/\/api\/needs-you\/feeds(\?|$)/, (route) => route.fulfill({ json: { revision: backend.open ? 1 : 2, feeds: { chatPlaces: backend.places() } } }));
  await page.route('**/api/anywhere/integrations**', (route) => backend.answer(route));
  await page.route('**/api/anywhere/chat-places**', (route) => backend.answer(route));
  await page.goto(`${dashboard.baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
  return page;
}

/** The right column shows the same feed, so the page can hold a second copy of the card. */
const cards = (page: Page) => page.getByTestId('chat-place-card');
const card = (page: Page) => page.getByTestId('activity-feed-tab').getByTestId('chat-place-card');
const picker = (page: Page) => page.getByTestId('integration-member-picker');

const dialog = (page: Page) => page.getByRole('dialog', { name: 'People to allow in “Team”' });

/** Checks Bo, allows him, and reads what the dialog says after it. */
async function allowBo(page: Page, backend: Backend): Promise<void> {
  await expect(dialog(page).getByRole('checkbox')).toHaveCount(1, { timeout: 30_000 });
  await expect(dialog(page)).toContainText('1 person is allowed already.');
  await expect(dialog(page)).not.toContainText(CY.name);
  await expect(dialog(page).getByRole('button', { name: 'Add people' })).toBeDisabled();
  await dialog(page).getByRole('checkbox', { name: BO.name }).check();
  await page.screenshot({ path: 'test-results/pan-7895/add-people.png' });
  await dialog(page).getByRole('button', { name: 'Add people' }).click();
  await expect(dialog(page)).toContainText('Bo Diddley can use Overdeck there now.');
  expect(backend.edits).toEqual([{ add: [BO], remove: [] }]);
  await expect.poll(() => backend.open).toBe(false);
}

async function expectNoNotice(page: Page): Promise<void> {
  // The page has its first answers when the number in the top bar is a plain one.
  await expect(page.getByTestId('needs-you-count')).toHaveText(/^\d+$/, { timeout: 30_000 });
  await expect(cards(page)).toHaveCount(0);
}

test('opens the people of the space from the top bar, and stays after the item left the list (PAN-8220)', async ({ browser }) => {
  const backend = new Backend();
  const page = await openPage(browser, backend, '/activity');
  const menu = page.getByTestId('needs-you-panel');
  const row = menu.getByTestId('needs-you-row').filter({ hasText: 'People to allow in “Team”' });
  await expect(cards(page).first()).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('flywheel-needs-you-indicator').click();
  await expect(row).toContainText(/waiting for \d+ (min|h|days?)/);
  await row.click();
  await expect(menu).toHaveCount(0);

  await allowBo(page, backend);
  await expect(cards(page)).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
  await page.screenshot({ path: 'test-results/pan-7895/added.png' });
  await dialog(page).getByRole('button', { name: 'Done' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await page.getByTestId('flywheel-needs-you-indicator').click();
  await expect(menu).toBeVisible();
  await expect(row).toHaveCount(0);
  expect(backend.unexpected).toEqual([]);
});

test('opens the people of the space from the notice, allows one of them, and the notice is gone after a reload', async ({ browser }) => {
  const backend = new Backend();
  const page = await openPage(browser, backend, '/activity');
  await expect(card(page)).toContainText('Overdeck is now in the Google Chat space “Team”', { timeout: 30_000 });
  await expect(card(page).getByRole('link', { name: 'Add people' })).toHaveAttribute('href', LINK);

  await card(page).getByRole('link', { name: 'Add people' }).click();
  await allowBo(page, backend);
  await dialog(page).getByRole('button', { name: 'Done' }).click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expectNoNotice(page);
  expect(backend.unexpected).toEqual([]);
});

test('opens from its address, keeps the section, and forgets the place after a reload', async ({ browser }) => {
  const backend = new Backend();
  const page = await openPage(browser, backend, LINK);
  await expect(picker(page).getByRole('heading', { name: 'People of “Team”' })).toBeInViewport({ timeout: 30_000 });
  await expect(page).toHaveURL(`${dashboard.baseUrl}/settings#anywhere-integrations`);
  await picker(page).getByRole('button', { name: 'Show everybody' }).click();
  await expect(picker(page).getByRole('listitem')).toHaveCount(3);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator(`[data-install-id="${INSTALL}"]`)).toBeVisible({ timeout: 30_000 });
  await expect(picker(page)).toHaveCount(0);
});

test('keeps the notice when the people do not load, and Not now ends it', async ({ browser }) => {
  const backend = new Backend();
  backend.membersFail = true;
  const page = await openPage(browser, backend, '/activity');
  await card(page).getByRole('link', { name: 'Add people' }).click({ timeout: 30_000 });
  await expect(dialog(page)).toContainText('Google Chat did not answer. Try again.', { timeout: 30_000 });
  await dialog(page).getByRole('link', { name: 'Open in Settings' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(picker(page)).toContainText('Could not load members: Google Chat did not answer. Try again.', { timeout: 30_000 });
  expect(backend.open).toBe(true);

  await page.goto(`${dashboard.baseUrl}/activity`, { waitUntil: 'domcontentloaded' });
  await card(page).getByRole('button', { name: 'Not now' }).click({ timeout: 30_000 });
  await expect(cards(page)).toHaveCount(0);
  expect(backend.open).toBe(false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expectNoNotice(page);
});
