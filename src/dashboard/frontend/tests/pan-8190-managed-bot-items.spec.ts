/**
 * PAN-8190 WI-3: what the managed bots promised to do, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway
 * `OVERDECK_HOME`. That server is a peer, so it wakes no bot and no agent starts. The test writes the items into that home
 * through the same records the server uses. All data here is made up; the pull request is known to nobody, so it stays open.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8190';
const HEAD = '4f1c2ab'.padEnd(40, '0');
let dashboard: IsolatedDashboard | null = null;

test.setTimeout(180_000);
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  process.env['OVERDECK_HOME'] = dashboard.home;
  mkdirSync(SHOT_DIR, { recursive: true });
});
test.afterAll(async () => {
  await (await import('../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  await dashboard?.stop();
  dashboard = null;
});

/** Two bots, and items of the first one in three states. The names begin with `name`, so two tests do not meet. */
async function seed(name: string): Promise<{ question: string }> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { insertAgentQuestion } = await import('../../../lib/overdeck/agent-question-records.js');
  const { changeManagedBotItem, insertManagedBotItem, OVERDECK_ITEM_ACTOR } = await import('../../../lib/overdeck/managed-bot-item-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  const slug = name.toLowerCase();
  const hex = (text: string) => Buffer.from(text.padEnd(16, '-')).toString('hex').slice(0, 32);
  const at = Date.now();
  const op = (what: string) => ({ id: `seed-${slug}-${what}`, fingerprint: what });
  const ids = [name, `${name} docs`].map((bot) => {
    const id = `mb_${hex(bot.toLowerCase())}`;
    insertManagedBot({
      id, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: bot.toLowerCase().replace(' ', '-'), name: bot, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
    }, op(id), at);
    return id;
  });
  const add = (title: string, urgent = false, isAboutPullRequest = false) => {
    const id = `mbi_${hex(`${slug}${title}`)}`;
    insertManagedBotItem({
      id, botId: ids[0]!, hostId, hostIsLocal: true, title: `${name}: ${title}`, urgent, dueAtMs: null, projectKey: null, owner: { kind: 'operator', id: hostId, label: 'You' }, installation: 'local', source: 'dashboard',
      chatId: null, jobId: null, thread: null, event: null, issueId: null,
      pullRequest: isAboutPullRequest ? { host: 'github.com', repository: 'example/site', number: 7, url: 'https://github.com/example/site/pull/7', head: HEAD } : null,
    }, OVERDECK_ITEM_ACTOR, op(title), at);
    return id;
  };
  const question = `q-${hex(slug).slice(0, 8)}`;
  insertAgentQuestion({
    id: question, title: `${name}: which day should it go out?`, context: 'Finance closes the books on Thursday.', choices: [{ label: 'Friday', effect: 'It has all the numbers.' }, { label: 'Monday', effect: 'People read it early.' }],
    recommended: null, careful: false, allowFreeAnswer: true, link: null, askerKind: 'conversation', askerId: `mbot-${slug}`, issueId: null, createdAtMs: at,
  });
  changeManagedBotItem(add('report'), 1, OVERDECK_ITEM_ACTOR, op('ask'), at, () => ({ action: 'ask', patch: { state: 'needs-you', decision: { kind: 'question', id: question } } }));
  const wait = { reason: 'CI has to pass first', on: { kind: 'pull-request' as const }, since: new Date(at).toISOString(), checkAt: new Date(at + 3 * 86_400_000).toISOString(), seen: null };
  changeManagedBotItem(add('page', true, true), 1, OVERDECK_ITEM_ACTOR, op('wait'), at, () => ({ action: 'wait', text: wait.reason, patch: { state: 'waiting', wait } }));
  add('issues');
  return { question };
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: wait, answer, hand over, cancel and switch off at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const board = page.getByTestId('bot-items');
    const row = (title: string) => board.getByTestId('bot-item').filter({ has: page.getByRole('heading', { name: `${name}: ${title}` }) });

    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    if (name === 'Wide') {
      await page.getByRole('button', { name: 'Show items' }).press('Enter');
      await expect(board.getByText(/^No items yet\./)).toBeVisible({ timeout: 30_000 });
      await shot('empty');
      await board.getByRole('button', { name: 'Back to Bots' }).press('Enter');
    }
    const { question } = await seed(name);
    await page.getByRole('button', { name: 'Show items' }).press('Enter');
    await expect(board.getByRole('heading', { name: 'Items', exact: true })).toBeFocused({ timeout: 30_000 });
    await expect(row('page')).toHaveAttribute('data-state', 'waiting', { timeout: 15_000 });
    await expect(row('page').getByTestId('bot-item-wait')).toContainText('Waits for the pull request example/site#7 at commit 4f1c2ab: CI has to pass first.');
    await expect(row('page').getByTestId('bot-item-dependencies')).toHaveText('Not over yet: Pull request example/site#7, not known now');

    // The same question on the phone. One answer here takes it away there.
    const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    await phone.goto(`${dashboard!.baseUrl}/m?tab=needs-you`, { waitUntil: 'domcontentloaded' });
    const card = phone.locator(`[data-question-id="${question}"]`);
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByRole('button', { name: /which day should it go out/ }).click();
    await expect(card.getByRole('button', { name: /^Friday/ })).toBeVisible();
    await phone.screenshot({ path: join(SHOT_DIR, `${width}-phone.png`) });
    const choices = row('report').getByRole('group', { name: `${name}: which day should it go out?` });
    await expect(choices).toBeVisible({ timeout: 15_000 });
    await shot('board');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    await choices.getByRole('button', { name: /^Friday/ }).press('Enter');
    await expect(row('report')).toHaveAttribute('data-state', 'working', { timeout: 15_000 });
    await expect(card).toHaveCount(0, { timeout: 15_000 });
    await phone.context().close();

    // Hand over, only with the keyboard.
    const details = row('issues').getByRole('button', { name: `Details of ${name}: issues` });
    await details.press('Enter');
    await row('issues').getByRole('button', { name: `Hand over: ${name}: issues` }).press('Enter');
    const form = row('issues').getByRole('form', { name: `Hand over ${name}: issues` });
    await expect(form.getByRole('combobox', { name: 'To' })).toBeFocused();
    await form.getByRole('combobox', { name: 'To' }).selectOption({ label: `${name} docs` });
    await shot('hand-over');
    if (width < 768) for (const button of await board.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await form.getByRole('button', { name: 'Hand over' }).press('Enter');
    await expect(board.getByText(`${name} docs has it now, with its links and comments.`)).toBeVisible();
    // Also from a row far down the page.
    await row('issues').getByText(/handed it over/).scrollIntoViewIfNeeded();
    await expect(board.getByText(`${name} docs has it now, with its links and comments.`)).toBeInViewport();
    await expect(row('issues').getByText(/handed it over/)).toBeVisible();

    // Cancel: the pull request is not touched.
    await row('page').getByRole('button', { name: `Details of ${name}: page` }).press('Enter');
    await row('page').getByRole('button', { name: `Cancel item: ${name}: page` }).press('Enter');
    await page.getByRole('button', { name: 'Cancel the item' }).press('Enter');
    await expect(row('page')).toHaveAttribute('data-state', 'canceled');
    await expect(row('page')).not.toContainText('merged');

    await board.getByRole('searchbox', { name: 'Search items' }).fill(`${name}: report`);
    await expect(board.getByTestId('bot-item')).toHaveCount(1);
    await board.getByRole('searchbox', { name: 'Search items' }).fill('');

    const toggle = board.getByRole('checkbox', { name, exact: true });
    await toggle.press('Space');
    await expect(board.getByText(`${name} adds no new items. Its chats and its approvals stay as they are.`)).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(row('report')).toBeVisible();
    await shot('after');

    await context.setOffline(true);
    await expect(board.getByRole('alert')).toContainText('These items may be old.', { timeout: 20_000 });
    await expect(row('report')).toBeVisible();
    await shot('offline');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
    await context.close();
  });
}
