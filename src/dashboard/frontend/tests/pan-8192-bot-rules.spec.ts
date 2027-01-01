/**
 * PAN-8192 WI-3: the rules of managed bots, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway
 * `OVERDECK_HOME`. That server is a peer, so no rule fires and no agent starts: a run stays where the test puts it. The test
 * writes the bot and one rule with its runs into that home through the same records the server uses. All data is made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8192';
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

/** A bot and a rule that answers in a thread of Slack, with one run that waits, one whose answer was refused and one skipped. */
async function seed(name: string): Promise<void> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const records = await import('../../../lib/overdeck/managed-bot-automation-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  const hex = (text: string) => Buffer.from(`${name}${text}`.toLowerCase().padEnd(16, '-')).toString('hex').slice(0, 32);
  const at = Date.now();
  const op = (what: string) => ({ id: `seed-${name.toLowerCase()}-${what}`, fingerprint: what });
  const botId = `mb_${hex('')}`;
  insertManagedBot({
    id: botId, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
  }, op('bot'), at);
  const owner = { kind: 'operator' as const, id: hostId, label: 'You' };
  const by = { principal: owner, botId: null };
  const id = `mbr_${hex('r')}`;
  const room = { kind: 'room' as const, door: 'slack' as const, key: 'T1|C1-1700000000.000100', label: '#dev in Slack' };
  records.insertManagedBotRule({
    id, botId, hostId, hostIsLocal: true, owner, installation: 'local', source: 'dashboard', proposedByBot: false, name: `${name} checks`, task: 'Find out why the checks fail.', projectKey: null, precheck: null,
    actions: ['items'], destination: room, trigger: { kind: 'cron', cron: '0 9 * * 1-5', timeZone: 'UTC' },
  }, by, op('rule'), at);
  const added = (key: string, age: number, more: object = {}) => {
    const run = { id: `mbrun_${hex(key)}`, occurrence: `seed:${key}`, cause: 'manual' as const, dueAtMs: at - age * 60_000, ...more };
    records.changeManagedBotRule(id, 1, by, op(key), at, () => ({ action: 'run', run }));
    return run.id;
  };
  records.changeManagedBotRule(id, 1, by, op('on'), at, () => ({ action: 'enable', patch: { state: 'enabled', approvedVersion: 1, audience: [], anchorMs: at, nextFireMs: at + 86_400_000 } }));
  added('s', 180, { skipped: { code: 'missed', reason: 'Overdeck was off. 3 earlier times were skipped.' } });
  const done = added('f', 120, { event: { subject: { event: 'check.failed', actor: 'ada', ref: 'example/site#7', branch: 'feature/a', head: HEAD, url: 'https://github.com/example/site/pull/7' }, text: null } });
  records.moveManagedBotRuleRun(done, ['due'], { state: 'admitted', message: { chatId: `mbc_${hex('c')}`, id: `mbm_${hex('m')}`, room } }, at);
  records.moveManagedBotRuleRun(done, ['admitted'], { state: 'finished' }, at);
  records.moveManagedBotRuleDelivery(done, ['pending'], { state: 'blocked', code: 'room-off' }, at);
  added('w', 1);
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: write, confirm, run, cancel and pause a rule at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const board = page.getByTestId('bot-rules');
    const row = (title: string) => board.getByTestId('bot-rule').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    if (name === 'Wide') {
      await page.getByRole('button', { name: 'Show rules' }).press('Enter');
      await expect(board.getByText(/^No rules yet\./)).toBeVisible({ timeout: 30_000 });
      await shot('empty');
      await board.getByRole('button', { name: 'Back to Bots' }).press('Enter');
    }
    await seed(name);
    await page.getByRole('button', { name: 'Show rules' }).press('Enter');
    await expect(board.getByRole('heading', { name: 'Rules', exact: true })).toBeFocused({ timeout: 30_000 });

    // The runs of a rule, each with what became of its answer.
    await row(`${name} checks`).getByRole('button', { name: `Details of ${name} checks` }).press('Enter');
    const runs = row(`${name} checks`).getByTestId('bot-rule-run');
    await expect(runs).toHaveCount(3, { timeout: 15_000 });
    await expect(runs.nth(1)).toContainText('Because checks fail, by ada, about example/site#7 at commit 4f1c2ab, on feature/a.');
    await expect(runs.nth(1).getByTestId('bot-rule-delivery')).toHaveText('Answer to #dev in Slack: not sent, here or anywhere else. Work from this chat is switched off in the settings.');
    await expect(runs.nth(2)).toContainText('Overdeck was off. 3 earlier times were skipped.');
    await shot('runs');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    if (width < 768) for (const button of await board.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await runs.nth(0).getByRole('button', { name: /^Cancel the run/ }).press('Enter');
    await expect(board.getByText('The run is stopped.')).toBeInViewport();
    await expect(runs.nth(0)).toHaveAttribute('data-state', 'canceled');
    await expect(runs.nth(0).getByTestId('bot-rule-delivery')).toHaveText('Answer to #dev in Slack: there is none, so nothing was sent.');

    // A new rule, only with the keyboard.
    await board.getByRole('button', { name: 'New rule' }).press('Enter');
    const form = page.getByRole('form', { name: 'New rule' });
    await expect(form.getByRole('combobox', { name: 'Bot' })).toBeFocused();
    await form.getByRole('combobox', { name: 'Bot' }).selectOption({ label: name });
    await form.getByRole('textbox', { name: 'Name' }).fill(`${name} report`);
    await form.getByRole('textbox', { name: 'Task' }).fill('Write what changed since yesterday.');
    await form.getByRole('combobox', { name: 'When' }).selectOption({ label: 'Weekdays (Mon–Fri)' });
    await form.getByLabel('Time zone').fill('Nowhere/Land');
    await form.getByRole('button', { name: 'Show what it would do' }).press('Enter');
    await expect(form.getByRole('alert')).toBeVisible();
    await form.getByLabel('Time zone').fill('Europe/Berlin');
    await form.getByRole('button', { name: 'Show what it would do' }).press('Enter');
    await expect(form.getByRole('region', { name: 'What it would do' })).toContainText('Monday to Friday at 09:00 (Europe/Berlin)');
    await shot('form');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    await form.getByRole('button', { name: 'Save as draft' }).press('Enter');
    const report = row(`${name} report`);
    await expect(report).toHaveAttribute('data-state', 'draft', { timeout: 15_000 });
    await expect(report.getByTestId('bot-rule-preview')).toContainText('About 5 runs a week.');
    await shot('draft');
    await report.getByRole('button', { name: `Confirm and switch on: ${name} report` }).press('Enter');
    await expect(report).toHaveAttribute('data-state', 'enabled');
    // The page takes one change at a time. The next button counts when it says that this one is done.
    await expect(board.getByText(`“${name} report” is on.`)).toBeVisible();
    await expect(report.getByTestId('bot-rule-times')).toContainText('Next: ');
    await report.getByRole('button', { name: `Run now: ${name} report` }).press('Enter');
    await expect(report.getByTestId('bot-rule-run')).toHaveAttribute('data-state', 'due');
    // The run can show before the change is done, and a button pressed then does nothing.
    await expect(board.getByText('It runs now.')).toBeVisible();
    await report.getByRole('button', { name: `Pause: ${name} report` }).press('Enter');
    await expect(report).toHaveAttribute('data-state', 'paused');

    // An edit makes it a draft again.
    await report.getByRole('button', { name: `Edit: ${name} report` }).press('Enter');
    const edit = page.getByRole('form', { name: `Edit ${name} report` });
    await edit.getByLabel('Time', { exact: true }).fill('10:30');
    await edit.getByRole('button', { name: 'Save as draft' }).press('Enter');
    await expect(report).toHaveAttribute('data-state', 'draft', { timeout: 15_000 });
    await expect(report).toContainText('at 10:30 (Europe/Berlin)');

    await context.setOffline(true);
    await expect(board.getByRole('alert')).toContainText('These rules may be old.', { timeout: 20_000 });
    await expect(report).toBeVisible();
    await shot('offline');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
    await context.close();
  });
}
