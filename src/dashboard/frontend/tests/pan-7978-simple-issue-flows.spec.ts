/**
 * PAN-7978: Start on the simple issue page, in a real browser. A start belongs to its issue, says how it went, also
 * after a reload and in a second tab, and typed text stays with its issue.
 *
 * On an isolated dashboard with a seeded store; no request that starts something reaches the server.
 * `npm run build` first.
 */
import { expect, test, type Page, type Route } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { minutesAgo, seedSimplePage, serverSays, simplePage, type SeededIssue } from './fixtures/simple-issue.js';

test.setTimeout(120_000);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ context }) => {
  await Promise.all(context.pages().map((page) => page.unrouteAll({ behavior: 'ignoreErrors' })));
});

const planned = (id: string, title: string): SeededIssue => ({ id, title, issue: { hasPlan: true }, derived: { state: 'planned' } });
const FIRST = planned('PAN-1', 'Remember the last open project');
const SECOND = planned('PAN-2', 'Show the size of a download');
const working = (id: string, title: string): SeededIssue => ({ id, title, issue: { state: 'in_progress' }, derived: { state: 'working' }, agents: [{ id: `agent-${id.toLowerCase()}` }] });

const RESTARTED = 'Overdeck restarted during the start.';

/** Answers every start with `answer` and keeps what the page sent. */
async function onStart(page: Page, answer: (route: Route) => unknown): Promise<unknown[]> {
  const sent: unknown[] = [];
  const handle = async (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent.push(route.request().postDataJSON());
    await answer(route);
  };
  await page.route('**/api/agents', handle);
  await page.route('**/api/issues/*/start-planning', handle);
  return sent;
}

async function open(page: Page, id: string): Promise<void> {
  await page.goto(`${dashboard.baseUrl}/issues/${id}`, { waitUntil: 'domcontentloaded' });
  await expect(simplePage(page).getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
}

const button = (page: Page, name: string) => simplePage(page).getByRole('button', { name, exact: true });
const home = (page: Page) => page.locator('[data-component="simple-home-page"]');

/** From Home to the simple page without a page load, so that a running start and typed text can stay. */
async function openFromMyWork(page: Page, issue: SeededIssue): Promise<void> {
  await expect(home(page)).toBeVisible();
  await page.evaluate((path) => {
    window.history.pushState(null, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, `/issues/${issue.id}`);
  await expect(simplePage(page).getByRole('heading', { level: 1, name: issue.title! })).toBeVisible();
}

test('a click on a row of Home opens the drawer over Home (PAN-8027)', async ({ page }) => {
  await seedSimplePage(page, [FIRST, SECOND]);
  await open(page, 'PAN-1');
  await button(page, 'My work').click();
  await home(page).getByText(SECOND.title!, { exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: SECOND.title! })).toBeVisible();
  await expect(home(page)).toBeVisible();
  await expect(simplePage(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/\?issue=PAN-2/);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(home(page)).toBeVisible();
});

test('a running start stays with its issue, and Back goes back', async ({ page }) => {
  await seedSimplePage(page, [FIRST, SECOND]);
  let refuse = () => {};
  const refused = new Promise<void>((resolve) => { refuse = resolve; });
  const sent = await onStart(page, async (route) => {
    await refused;
    await route.fulfill({ status: 422, json: { error: 'Codex authentication expired' } });
  });
  await open(page, 'PAN-1');
  await button(page, 'Start work').press('Enter');
  await expect(simplePage(page).getByText('Getting ready')).toBeVisible();
  expect(await simplePage(page).evaluate((root) => root.contains(document.activeElement)), 'the focus stays on the page').toBe(true);

  await button(page, 'My work').click();
  await openFromMyWork(page, SECOND);
  await expect(button(page, 'Start work')).toBeEnabled();
  await expect(simplePage(page).getByText('Getting ready')).toHaveCount(0);

  await page.goBack();
  await openFromMyWork(page, FIRST);
  await expect(simplePage(page).getByText('Getting ready')).toBeVisible();
  refuse();
  await expect(simplePage(page).getByText('The coding agent is not signed in.')).toBeVisible();
  expect(sent).toEqual([{ issueId: 'PAN-1' }]);
});

test('typed text stays with its issue', async ({ page }) => {
  await seedSimplePage(page, [working('PAN-1', FIRST.title!), working('PAN-2', SECOND.title!)]);
  await open(page, 'PAN-1');
  const box = simplePage(page).getByRole('textbox', { name: 'Message to the agent' });
  await box.fill('Use the sidebar list');
  await button(page, 'My work').click();
  await openFromMyWork(page, SECOND);
  await expect(box).toHaveValue('');
  await button(page, 'My work').click();
  await openFromMyWork(page, FIRST);
  await expect(box).toHaveValue('Use the sidebar list');
});

test('a refused start says why and what to do, and starts again', async ({ page }) => {
  await seedSimplePage(page, [FIRST]);
  const raw = 'Workspace has uncommitted changes: src/a.ts';
  const sent = await onStart(page, (route) => route.fulfill({ status: 422, json: { error: raw } }));
  await open(page, 'PAN-1');
  await button(page, 'Start work').click();
  await expect(simplePage(page).getByText('There are unsaved changes from earlier work.')).toBeVisible();
  await expect(simplePage(page).getByText('Commit or discard them in the issue\'s folder, then start again.')).toBeVisible();
  await expect(simplePage(page).getByText(raw)).toBeHidden();
  await simplePage(page).getByText('Read the report').press('Enter');
  await expect(simplePage(page).getByText(raw)).toBeVisible();
  await button(page, 'Start again').press('Space');
  await expect.poll(() => sent.length).toBe(2);
});

test('an issue without a plan is planned first, and the work follows', async ({ page }) => {
  await seedSimplePage(page, [{ id: 'PAN-1', derived: { state: 'backlog' } }]);
  const sent = await onStart(page, (route) => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"started"}\n\ndata: {"type":"complete"}\n\n' }));
  await open(page, 'PAN-1');
  await button(page, 'Plan and start…').click();
  const plan = page.getByRole('dialog', { name: 'Plan: PAN-1' });
  await plan.getByRole('button', { name: 'Plan it, then build it by itself' }).click();
  await expect.poll(() => sent).toEqual([expect.objectContaining({ auto: true, autoStart: true })]);
  await expect(plan).toHaveCount(0);

  await serverSays(page, [working('PAN-1', FIRST.title!)]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(simplePage(page).getByText('Building', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(button(page, 'Plan and start…')).toHaveCount(0);
});

test('a start cut off by a restart says so after a reload and in a second tab', async ({ page, context }) => {
  const start = (phase: 'preparing' | 'failed', reason?: string): SeededIssue => ({ ...FIRST, derived: { state: 'planned', start: { phase, step: 'work', at: minutesAgo(1), ...(reason ? { reason } : {}) } } });
  await seedSimplePage(page, [start('preparing')]);
  await open(page, 'PAN-1');
  await expect(simplePage(page).getByText('Getting ready')).toBeVisible();
  await expect(button(page, 'Start work')).toHaveCount(0);

  await serverSays(page, [start('failed', RESTARTED)]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const second = await context.newPage();
  await seedSimplePage(second, []);
  await open(second, 'PAN-1');
  for (const tab of [page, second]) {
    await expect(simplePage(tab).getByText('The start failed')).toBeVisible({ timeout: 30_000 });
    await expect(simplePage(tab).getByText(RESTARTED).first()).toBeVisible();
    await expect(button(tab, 'Start again')).toBeEnabled();
  }
});

test('a task that was set aside asks once before it starts', async ({ page }) => {
  await seedSimplePage(page, [{ ...FIRST, issue: { hasPlan: true, labels: ['parked'] }, derived: { state: 'parked' } }]);
  const sent = await onStart(page, (route) => route.fulfill({ json: { success: true } }));
  await open(page, 'PAN-1');
  const dialog = page.getByRole('alertdialog', { name: 'Start PAN-1?' });
  await button(page, 'Start anyway').press('Enter');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  expect(sent).toEqual([]);

  await button(page, 'Start anyway').press('Enter');
  await dialog.getByRole('button', { name: 'Start anyway' }).click();
  await expect.poll(() => sent.length).toBe(1);
  await expect(dialog).toHaveCount(0);
  expect(await simplePage(page).evaluate((root) => root.contains(document.activeElement)), 'the focus stays on the page').toBe(true);
});
