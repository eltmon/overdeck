/**
 * PAN-8025: Start and Merge ask and answer the same way in every place, in a real browser.
 *
 * Each place starts a planned issue (accepted, refused, warned about) and plans one without a plan, at two widths. Each
 * answer is looked at in light and dark. Merge asks first on Home, at the address of an issue and in Work, Merge.
 *
 * On an isolated dashboard with a seeded store; no request that starts or merges something reaches the server.
 * `npm run build` first. Pictures go to docs/screenshots/pan-8025/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { contrast } from './fixtures/contrast.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedSimplePage, type SeededIssue } from './fixtures/simple-issue.js';

test.setTimeout(120_000);

const SCREENSHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8025');
const WIDTHS = [1440, 736] as const;

const PR = { url: 'https://github.com/acme/demo/pull/9', number: 9, state: 'open', reviewState: 'approved', checks: 'green', mergeable: true } as const;
const ISSUES: SeededIssue[] = [
  { id: 'PAN-1', title: 'Remember the last open project', issue: { hasPlan: true }, derived: { state: 'planned' } },
  { id: 'PAN-2', title: 'Show the size of a download', derived: { state: 'backlog' } },
  { id: 'PAN-3', title: 'Sort the project list by name', issue: { state: 'in_review' }, derived: { state: 'ready', pr: PR } as SeededIssue['derived'] },
];

const METRICS = { today: { totalCost: 10.77, agentCount: 0, activeCount: 0, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } };
const PREREQUISITES = {
  platform: 'linux', allRequiredFound: true, checks: [], auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null }, memory: { availableGb: 31.2, warnGb: 4, low: false },
};
const WARNING = 'Little free memory is left: 2.1 GB.';
const REFUSAL = 'Workspace has uncommitted changes: src/a.ts';

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

interface Sent { url: string; body: unknown }

/** Answers each start, planning and merge with `answer.now` and keeps what the page sent. */
async function open(page: Page, url: string, mode: 'simple' | 'advanced', width: number) {
  const sent: Sent[] = [];
  const answer: { now: (route: Route) => Promise<void> } = { now: (route) => route.fulfill({ json: { success: true } }) };
  const handle = async (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent.push({ url: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    await answer.now(route);
  };
  await seedSimplePage(page, ISSUES);
  await page.addInitScript((uiMode) => {
    localStorage.setItem('overdeck:ui-mode', uiMode);
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  }, mode);
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: METRICS }));
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: PREREQUISITES }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: 'overdeck', name: 'overdeck', path: '/home/dev/overdeck', githubRepo: 'acme/overdeck', issuePrefixes: ['PAN'] }] }));
  await page.route('**/api/agents', handle);
  await page.route('**/api/issues/*/start-planning', handle);
  await page.route('**/api/issues/*/merge', handle);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${dashboard.baseUrl}${url}`, { waitUntil: 'domcontentloaded' });
  return { sent, answer };
}

/** In light and dark: the text can be read and the box is on the screen. Keeps the wide picture in light, the narrow one in dark. */
async function look(page: Page, box: Locator, name: string, width: number): Promise<void> {
  // A message under the pointer does not close itself while it is looked at.
  await box.hover();
  // A toast slides in and a question fades in.
  await box.evaluate((element) => Promise.allSettled(element.getAnimations({ subtree: true }).map((animation) => animation.finished)));
  await expect(box).toBeInViewport({ ratio: 0.99 });
  for (const dark of [false, true]) {
    await page.evaluate((on) => {
      document.documentElement.classList.add('no-transitions');
      document.documentElement.classList.toggle('dark', on);
    }, dark);
    const texts = box.locator(':is(h2, h3, p, button, summary, [data-title], [data-description])').filter({ hasText: /\w/, visible: true });
    expect(await texts.count()).toBeGreaterThan(0);
    for (const text of await texts.all()) {
      expect(await contrast(text), `${name} ${dark ? 'dark' : 'light'}: ${await text.innerText()}`).toBeGreaterThanOrEqual(4.5);
    }
    const cutOff = await box.evaluate((element) => [document.documentElement, ...element.querySelectorAll('h2, h3, p, button, [data-title], [data-description]')]
      .filter((node) => node.checkVisibility() && node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).display !== 'inline').map((node) => node.textContent!.trim().slice(0, 40)));
    expect(cutOff, `${name}: cut off or scrolls sideways`).toEqual([]);
    if (dark === (width < 1000)) {
      await page.screenshot({ path: path.join(SCREENSHOTS, `${name}-${width}-${dark ? 'dark' : 'light'}.png`), animations: 'disabled' });
    }
  }
}

const toast = (page: Page, text: string) => page.locator('[data-sonner-toast]').filter({ hasText: text });
const question = (page: Page, name: string) => page.getByRole('alertdialog', { name });

/** PAN-8036: neither a held Enter nor two quick ones answer the question. `down` of a key that is down is its repeat. */
async function holdEnter(page: Page, button: Locator, asked: Locator): Promise<void> {
  await button.focus();
  for (let i = 0; i < 12; i++) { await page.keyboard.down('Enter'); await page.waitForTimeout(40); }
  await page.keyboard.up('Enter');
  await expect(asked.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(asked).toHaveCount(0);
}

interface Place {
  name: string;
  mode: 'simple' | 'advanced';
  /** Where the button of the issue stands. */
  url: (issue: string) => string;
  /** Presses the Start of PAN-1. */
  start: (page: Page) => Promise<void>;
  /** Presses what plans PAN-2. Without it the server says that PAN-1 has no plan. */
  plan?: (page: Page) => Promise<void>;
}

const home = (page: Page) => page.locator('[data-component="home-page"]');
async function pressLoop(page: Page, issue: string, name: RegExp): Promise<void> {
  const issues = page.getByRole('tab', { name: 'Issues' });
  if (await issues.isVisible()) await issues.click();
  const row = page.locator(`[data-testid="loop-issue-row"][data-issue="${issue}"]`);
  await row.hover();
  await row.getByRole('button', { name }).click();
}

const PLACES: Place[] = [
  {
    name: 'home', mode: 'simple', url: () => '/',
    start: (page) => home(page).getByRole('button', { name: 'Start work', exact: true }).click(),
    plan: (page) => home(page).getByRole('button', { name: 'Plan and start…', exact: true }).click(),
  },
  {
    name: 'drawer', mode: 'advanced', url: (issue) => `/work/board?issue=${issue}`,
    start: (page) => page.getByTestId('issue-top-band').getByRole('button', { name: 'Start work' }).click(),
    plan: (page) => page.getByTestId('issue-top-band').getByRole('button', { name: 'Plan and start…' }).click(),
  },
  {
    name: 'needs-you', mode: 'advanced', url: () => '/work/board',
    start: (page) => page.locator('[data-needs-you="PAN-1"]').getByRole('button', { name: 'Start work' }).click(),
  },
  {
    name: 'board', mode: 'advanced', url: () => '/work/board',
    start: (page) => page.getByTestId('issue-card-PAN-1').getByRole('button', { name: /Start/ }).click(),
    plan: async (page) => {
      // The menu of a card stands inside its column, which clips it under a low card.
      await page.getByTestId('issue-card-PAN-2').evaluate((card) => card.scrollIntoView({ block: 'start' }));
      await page.getByTestId('issue-card-PAN-2').click({ button: 'right' });
      await page.getByRole('menuitem', { name: /Plan and start…/ }).click();
    },
  },
  {
    name: 'loop', mode: 'advanced', url: () => '/work/loop',
    start: (page) => pressLoop(page, 'PAN-1', /^Start/),
    plan: (page) => pressLoop(page, 'PAN-2', /^Plan and start…/),
  },
];

for (const width of WIDTHS) {
  for (const place of PLACES) {
    test(`${place.name} at ${width} px: a start that is accepted, refused and warned about`, async ({ page }) => {
      const { sent, answer } = await open(page, place.url('PAN-1'), place.mode, width);
      const start = { url: '/api/agents', body: { issueId: 'PAN-1' } };

      answer.now = (route) => route.fulfill({ status: 422, json: { error: REFUSAL } });
      await place.start(page);
      const refused = toast(page, 'PAN-1 did not start: There are unsaved changes from earlier work.');
      await look(page, refused, `${place.name}-refused`, width);
      await expect(refused).toContainText('Commit or discard them in the issue\'s folder, then start again.');
      await expect(page.getByRole('button', { name: 'Start anyway' })).toHaveCount(0);
      if (place.name === 'drawer') {
        const drawer = page.getByTestId('issue-drawer');
        const line = await drawer.getByRole('alert').filter({ hasText: 'The start failed:' }).boundingBox();
        const title = await drawer.getByRole('heading', { name: 'Remember the last open project' }).boundingBox();
        expect(line!.y, 'the reason stands under the title').toBeGreaterThanOrEqual(title!.y + title!.height);
        await drawer.getByText('Read the report').click();
        await expect(drawer.getByText(REFUSAL)).toBeVisible();
        await drawer.getByText('Read the report').click();
      }

      // The same request again, and now a warning, which one press accepts.
      answer.now = (route) => route.fulfill({ status: 409, json: { requiresAcknowledgement: true, guardrails: { warnings: [{ message: WARNING }] } } });
      await refused.getByRole('button', { name: 'Start again' }).click();
      const warned = question(page, 'Start PAN-1 anyway?');
      await look(page, warned, `${place.name}-warning`, width);
      await expect(warned).toContainText(WARNING);
      // The old message fades out for 200 ms, and a new one in that time would go away with it.
      await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
      expect(sent).toEqual([start, start]);

      answer.now = (route) => route.fulfill({ json: { success: true } });
      await warned.getByRole('button', { name: 'Start anyway' }).click();
      await look(page, toast(page, 'Started PAN-1. An agent is on it.'), `${place.name}-started`, width);
      await expect(warned).toHaveCount(0);
      await expect(page.locator('[data-sonner-toast]')).toHaveCount(1);
      expect(sent).toEqual([start, start, { ...start, body: { issueId: 'PAN-1', guardrailAcknowledged: true } }]);
    });

    test(`${place.name} at ${width} px: an issue without a plan`, async ({ page }) => {
      const issue = place.plan ? 'PAN-2' : 'PAN-1';
      const { sent, answer } = await open(page, place.url(issue), place.mode, width);
      if (!place.plan) answer.now = (route) => route.fulfill({ status: 422, json: { error: 'No workspace xBRIEF found' } });
      await (place.plan ?? place.start)(page);
      const plan = page.getByRole('dialog', { name: `Plan: ${issue}` });
      await look(page, plan, `${place.name}-no-plan`, width);
      const before = sent.length;
      expect(before, 'the window asks before anything is planned').toBe(place.plan ? 0 : 1);
      if (place.name === 'drawer') {
        // Escape is for the question alone, and the drawer behind it stays.
        await page.keyboard.press('Escape');
        await expect(plan).toHaveCount(0);
        await expect(page.getByTestId('issue-drawer')).toBeVisible();
        await place.plan!(page);
        await plan.getByText('More options').click();
        await look(page, plan, 'drawer-no-plan-options', width);
        const icon = await plan.locator('.badge-bg-signal-review').first().boundingBox();
        expect([icon!.width, icon!.height]).toEqual([56, 56]);
      }

      answer.now = (route) => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"started"}\n\ndata: {"type":"complete"}\n\n' });
      await plan.getByRole('button', { name: 'Plan it, then build it by itself' }).click();
      await expect(plan).toHaveCount(0);
      await expect(toast(page, `Planning ${issue}. Work starts by itself afterwards.`)).toBeVisible();
      expect(sent.slice(before)).toEqual([{ url: `/api/issues/${issue}/start-planning`, body: expect.objectContaining({ auto: true, autoStart: true }) }]);
    });
  }

  test(`home with the agents and the cost at ${width} px: a held Enter does not merge`, async ({ page }) => {
    const { sent } = await open(page, '/', 'simple', width);
    await home(page).getByRole('button', { name: 'Show agents and cost' }).click();
    await expect(home(page).getByRole('button', { name: 'Hide agents and cost' })).toBeVisible();
    await holdEnter(page, home(page).getByRole('button', { name: 'Merge to main', exact: true }), question(page, 'Merge PAN-3 to main?'));
    expect(sent).toEqual([]);
  });

  for (const [name, url, mode, button] of [
    ['home', '/', 'simple', (page: Page) => home(page).getByRole('button', { name: 'Merge to main', exact: true })],
    ['address', '/issues/PAN-3', 'simple', (page: Page) => page.locator('main').getByTestId('issue-top-band').getByRole('button', { name: 'Merge to main', exact: true })],
    ['work-merge', '/work/merge', 'advanced', (page: Page) => page.getByTestId('merge-btn-PAN-3')],
  ] as const) {
    test(`${name} at ${width} px: a merge asks first and says what happened`, async ({ page }) => {
      const { sent, answer } = await open(page, url, mode, width);
      const asked = question(page, 'Merge PAN-3 to main?');
      await button(page).click();
      await look(page, asked, `${name}-merge`, width);
      await asked.getByRole('button', { name: 'Cancel' }).click();
      await expect(asked).toHaveCount(0);
      expect(sent).toEqual([]);

      await holdEnter(page, button(page), asked);
      expect(sent).toEqual([]);

      answer.now = (route) => route.fulfill({ status: 409, json: { error: 'The review is not approved' } });
      await button(page).click();
      await asked.getByRole('button', { name: 'Merge to main' }).click();
      const refused = toast(page, 'PAN-3 was not merged');
      await look(page, refused, `${name}-merge-refused`, width);
      await expect(refused).toContainText('The review is not approved');
      expect(sent.map((request) => request.url)).toEqual(['/api/issues/PAN-3/merge']);

      answer.now = (route) => route.fulfill({ json: { success: true } });
      await expect(button(page)).toBeEnabled();
      await button(page).click();
      await asked.getByRole('button', { name: 'Merge to main' }).click();
      await expect(toast(page, 'The merge of PAN-3 has started.')).toBeVisible();
      expect(sent).toHaveLength(2);
    });
  }
}
