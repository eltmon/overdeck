/**
 * PAN-7057: a conversation that waits for approval says so, with the age, on
 * its row and in its view, and allowing an old prompt asks a second time.
 * Run `npm run build` first: the isolated dashboard serves the built frontend.
 */
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const screenshots = fileURLToPath(new URL('../test-results/pan-7057/', import.meta.url));
const project = { key: 'overdeck', name: 'Overdeck', path: '/workspaces/overdeck' };
const since = new Date(Date.now() - 22.5 * 3_600_000).toISOString();

const row = (id: number, name: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, name, title, tmuxSession: `conv-${name}`, status: 'active', cwd: project.path, issueId: null, harness: 'claude-code',
  createdAt: new Date(Date.now() - 30 * 3_600_000).toISOString(), endedAt: null, lastAttachedAt: null, lastActivityAt: since,
  sessionAlive: true, isWorking: false, startedBy: 'operator', ...extra,
});
const child = row(2, 'planner', 'Plan the importer', {
  parentConversationId: 1, parentConversationName: 'lead',
  pendingInputKinds: ['permissionRequest'], pendingInputCount: 1, approvalWaitingSince: since,
});
// A flat row, a child under the conversation that started it, and a row that waits for nothing.
const waiting = { pendingInputKinds: ['permissionRequest'], pendingInputCount: 1, approvalWaitingSince: since };
const conversations = [row(1, 'lead', 'Lead the importer work'), child, row(3, 'notes', 'Release notes'), row(4, 'audit', 'Audit the backups', waiting)];
const pendingPermission = {
  signature: 'Bash command::git status::1:Yes|2:No', answerable: true, agentLabel: 'Main agent', agentKey: 'main', toolName: 'Bash',
  header: 'Bash command', clipped: false, inputPreview: null, detailLines: ['git status --short; find . -newer plan.md', 'Check what changed'],
  reason: null, options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }], since,
};

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

/** Serves the fixture conversations; the permission door refuses an allow until it carries the prompt's start time. */
async function serve(page: Page): Promise<Array<Record<string, unknown>>> {
  const answers: Array<Record<string, unknown>> = [];
  await page.addInitScript(() => localStorage.setItem('overdeck:bots-hint-seen', '1'));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await pollNeedsYouRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route(/\/api\/conversations(\?.*)?$/, (route) => route.fulfill({ json: conversations }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [{ name: 'planner', title: child.title, pendingPermission }] }));
  for (const key of ['2', 'planner']) await page.route(`**/api/conversations/${key}`, (route) => route.fulfill({ json: child }));
  await page.route('**/api/conversations/planner/**', (route) => {
    const url = route.request().url();
    if (url.includes('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false } });
    if (!url.endsWith('/permission')) return route.fulfill({ json: [] });
    const body = route.request().postDataJSON() as Record<string, unknown>;
    answers.push(body);
    return body['choice'] !== 'deny' && body['confirmedSince'] !== since
      ? route.fulfill({ status: 409, json: { error: 'This prompt has waited 22 h.', code: 'late-approval-unconfirmed', since, ageMs: 22.5 * 3_600_000 } })
      : route.fulfill({ json: { ok: true, answered: body['choice'] } });
  });
  return answers;
}

for (const [name, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`${name}: the card shows the wait, and a late approval asks a second time`, async ({ browser }) => {
    const page = await browser.newPage({ viewport });
    const answers = await serve(page);
    await page.goto(`${dashboard.baseUrl}/popout/conversation/2`, { waitUntil: 'domcontentloaded' });
    const card = page.getByTestId('conversation-permission-card');
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('permission-wait')).toHaveText('Waiting for approval, 22 h');
    await expect(page.getByTestId('permission-late')).toContainText('may have changed');
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: `${screenshots}${name}-card.png` });

    await card.getByRole('button', { name: 'Allow once' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('This prompt has waited 22 h');
    await expect(dialog.getByRole('button', { name: 'Keep waiting' })).toBeFocused();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${screenshots}${name}-confirm.png` });
    await dialog.getByRole('button', { name: 'Keep waiting' }).click();
    await expect(dialog).toHaveCount(0);
    expect(answers).toHaveLength(1);

    await card.getByRole('button', { name: 'Allow once' }).click();
    await dialog.getByRole('button', { name: 'Allow anyway' }).click();
    await expect(card).toContainText('Confirming');
    expect(answers.at(-1)).toMatchObject({ choice: 'allow-once', confirmedSince: since });
    await page.context().close();
  });

  test(`${name}: the list shows a waiting child under its parent`, async ({ browser }) => {
    const page = await browser.newPage({ viewport });
    await serve(page);
    await page.goto(`${dashboard.baseUrl}${name === 'phone' ? '/m' : `/command-deck/${project.name}`}`, { waitUntil: 'domcontentloaded' });
    if (name === 'phone') {
      await page.getByRole('button', { name: 'Conversations' }).click({ timeout: 60_000 });
      await page.getByRole('region', { name: 'Conversations' }).getByRole('button', { name: /^Overdeck/ }).click();
    }
    const waits = page.getByText('Waiting for approval, 22 h', { exact: true });
    await expect(waits).toHaveCount(2, { timeout: 60_000 });
    for (const wait of await waits.all()) {
      await expect(wait).toBeVisible();
      expect(await wait.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${screenshots}${name}-list.png` });
    await page.context().close();
  });
}
