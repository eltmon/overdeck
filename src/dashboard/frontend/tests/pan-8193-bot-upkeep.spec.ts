/**
 * PAN-8193: "Budget and upkeep" of a managed bot, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway `OVERDECK_HOME`. No model is asked: the bot is
 * told to tidy and to look around only while it has nothing to read. The test writes the bot, its notes and what it suggests into that
 * home through the same records the server uses. All data is made up.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8193';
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

async function seedBot(name: string): Promise<{ id: string; hostId: string }> {
  const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
  const { defaultManagedBotAdmissionDeps } = await import('../../server/services/managed-bots/authority-admission.js');
  const hostId = await defaultManagedBotAdmissionDeps().selfId();
  const id = `mb_${Buffer.from(name.toLowerCase().padEnd(16, '-')).toString('hex').slice(0, 32)}`;
  insertManagedBot({
    id, ownerId: `operator:${hostId}`, hostId, hostLabel: 'Desk', hostIsLocal: true, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [],
  }, { id: `seed-${name}-bot`, fingerprint: 'bot' }, Date.now());
  return { id, hostId };
}

/** One suggestion, and two proposals about private notes of the operator. */
async function seedUpkeep(name: string, bot: { id: string; hostId: string }): Promise<void> {
  const { insertManagedBotMemory } = await import('../../../lib/overdeck/managed-bot-memory-records.js');
  const { insertManagedBotTidyChange } = await import('../../../lib/overdeck/managed-bot-tidy-records.js');
  const { saveManagedBotNextSteps } = await import('../../../lib/overdeck/managed-bot-upkeep-records.js');
  const reader = { kind: 'operator' as const, id: bot.hostId, label: 'You' };
  const write = async (text: string) => {
    const outcome = await insertManagedBotMemory(
      { botId: bot.id, hostId: bot.hostId, hostIsLocal: true, kind: 'private', projectKey: null, reader, text }, { principal: reader, source: 'dashboard', mayWrite: () => true }, { id: `seed-${name}-${text}`.replace(/\W/g, '-'), fingerprint: text }, Date.now(),
    );
    if (outcome.kind !== 'saved') throw new Error(outcome.kind);
    return { id: outcome.note.id, revision: 1 };
  };
  const [friday, releases] = [await write('We release every Friday'), await write('Releases go out on Friday')];
  const change = { botId: bot.id, projectKey: null, reader, isAutomatic: false };
  insertManagedBotTidyChange({ ...change, id: `mbt_${name}1`, action: 'delete', note: friday, keep: releases, text: null, why: 'The same fact stands there twice.', origins: [{ kind: 'note', ...releases }], fingerprint: '1' }, Date.now());
  insertManagedBotTidyChange({ ...change, id: `mbt_${name}2`, action: 'edit', note: releases, keep: null, text: 'Releases go out on Friday, after the checks', why: 'This is clearer.', origins: [{ kind: 'note', ...releases }], fingerprint: '2' }, Date.now());
  saveManagedBotNextSteps(bot, [{
    id: `mbstep_${name}`, why: 'It blocks two open pull requests.',
    finding: { key: 'check', scope: 'seed', revision: '1', source: 'checks', projectKey: null, title: 'example/site#9 Change the header', evidence: 'Failed: test at commit 4f1c2ab.', url: 'https://github.com/example/site/pull/9' },
  }], Date.now());
}

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: budget, suggestions and memory at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    // The page asks again every 5 seconds. Its clock moves there at once where a step waits for that.
    await page.clock.install();
    const nextPoll = () => page.clock.fastForward(5_000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const shot = (step: string) => page.screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`), fullPage: true });
    const board = page.getByTestId('bot-upkeep');
    const status = board.getByRole('status').first();
    const section = (title: string) => board.getByRole('region', { name: title, exact: true });

    const bot = await seedBot(name);
    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: `Budget and upkeep of ${name}` }).press('Enter');
    await expect(board.getByRole('heading', { name: `${name}: budget and upkeep` })).toBeFocused({ timeout: 30_000 });

    // Nothing to read, so neither of them asks a model.
    await expect(section('Budget')).toContainText('No budget yet');
    await expect(section('Look around')).toContainText('No suggestions now.');
    await expect(section('Tidy the memory')).toContainText('Nothing to decide.');
    await shot('empty');
    await section('Tidy the memory').getByRole('button', { name: 'Tidy now: the memory' }).press('Enter');
    await nextPoll();
    await expect(section('Tidy the memory')).toContainText('There was nothing new, so no model was asked.', { timeout: 15_000 });

    // The budget, only with the keyboard, and one that could never let a turn start.
    await section('Budget').getByRole('button', { name: 'Set a budget' }).press('Enter');
    const budget = page.getByRole('form', { name: 'Budget' });
    await expect(budget.getByLabel('A day, in USD')).toBeFocused();
    await budget.getByLabel('A day, in USD').fill('5');
    await budget.getByLabel(/^Set aside for each turn/).fill('6');
    await budget.getByLabel(/^Set aside for each turn/).press('Enter');
    await expect(budget.getByRole('alert')).toContainText('must fit into the daily');
    await budget.getByLabel(/^Set aside for each turn/).fill('1');
    await shot('budget-form');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    await budget.getByRole('button', { name: 'Save' }).press('Enter');
    await expect(status).toHaveText('The budget is saved. It counts from the next turn.');
    await expect(status).toBeInViewport();
    await expect(section('Budget')).toContainText('$0.00 of $5.00 spent');

    // When it looks around, and when it tidies.
    await section('Look around').getByRole('button', { name: 'Set up when it looks around' }).press('Enter');
    const look = page.getByRole('form', { name: 'Look around' });
    await expect(look.getByRole('listitem')).toHaveCount(4, { timeout: 15_000 });
    await shot('look-form');
    await look.getByRole('button', { name: 'Switch on' }).press('Enter');
    await expect(section('Look around')).toContainText('Monday to Friday at 08:00, 12:00, 16:00, 20:00');
    await section('Look around').getByRole('button', { name: 'Switch off looking around' }).press('Enter');
    await expect(section('Look around')).toContainText('Off. It looks around only when you ask.');
    await section('Tidy the memory').getByRole('button', { name: 'Set up when it tidies' }).press('Enter');
    const tidy = page.getByRole('form', { name: 'Tidy the memory' });
    await tidy.getByLabel('When').selectOption({ label: 'Every Monday after 03:00, when there was something new' });
    await shot('tidy-form');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    await tidy.getByRole('button', { name: 'Save' }).press('Enter');
    await expect(section('Tidy the memory')).toContainText('Every Monday after 03:00');

    await seedUpkeep(name, bot);
    await nextPoll();
    await expect(section('Look around').getByTestId('bot-next-step')).toContainText('example/site#9 Change the header', { timeout: 15_000 });
    const proposals = section('Tidy the memory').getByRole('list', { name: 'Proposals' });
    await expect(proposals.getByTestId('bot-tidy-change')).toHaveCount(2, { timeout: 15_000 });
    await shot('suggestions');
    await section('Tidy the memory').screenshot({ path: join(SHOT_DIR, `${width}-proposals.png`) });
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    if (width < 768) for (const button of await board.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await section('Look around').getByRole('button', { name: /^Dismiss: example\/site#9/ }).press('Enter');
    await expect(section('Look around')).toContainText('No suggestions now.');

    // Accept the first change. The second one is for a note that is still the same, so it stays.
    await proposals.getByRole('button', { name: 'Accept: Remove, We release every Friday' }).press('Enter');
    await expect(status).toHaveText('Saved. You can undo it below.');
    await expect(proposals.getByTestId('bot-tidy-change')).toHaveCount(1);
    await expect(board.getByRole('heading', { name: 'Tidy the memory' })).toBeFocused();
    await expect(proposals).toBeInViewport();
    const done = section('Tidy the memory').getByRole('list', { name: 'Done' });
    await done.getByRole('button', { name: 'Undo: Remove, We release every Friday' }).press('Enter');
    await expect(done).toContainText('Undone');
    await expect(done.getByRole('button')).toHaveCount(0);
    await shot('undone');

    await context.setOffline(true);
    await nextPoll();
    await expect(board.getByRole('alert')).toContainText('This page may be old.', { timeout: 20_000 });
    await expect(proposals).toBeVisible();
    await shot('offline');
    expect(await isTooWide(page)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
    await context.close();
  });
}
