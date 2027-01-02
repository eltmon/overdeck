/**
 * PAN-8199: the ready-made jobs, taking over a bot and its second look, at desktop and phone width, from the keyboard.
 *
 * `npm run build` first: the fixture serves the *built* frontend and runs the *built* server on a throwaway `OVERDECK_HOME`. No model is asked,
 * because no message is sent. The folder that is imported and the project are made here. All data is made up.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = 'test-results/pan-8199';
const git = promisify(execFile);
let dashboard: IsolatedDashboard | null = null;

test.setTimeout(180_000);
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  mkdirSync(SHOT_DIR, { recursive: true });
  const site = join(dashboard.home, 'site');
  mkdirSync(site);
  await git('git', ['init', '-q', '-b', 'main', site]);
  writeFileSync(join(dashboard.home, 'projects.yaml'), `projects:\n  site:\n    name: site\n    path: ${site}\n    issue_prefix: SITE\n`);
  for (const name of ['Wide', 'Narrow']) {
    const folder = join(dashboard.home, `old-${name}`, 'workspace');
    mkdirSync(join(folder, 'skills', 'deploy-check'), { recursive: true });
    writeFileSync(join(folder, 'IDENTITY.md'), `# Identity\n\n- Name: ${name} helper\n`);
    writeFileSync(join(folder, 'SOUL.md'), 'Answer in two sentences.\nRead https://example.com/handbook first.\n');
    writeFileSync(join(folder, 'MEMORY.md'), '# Releases\n\nWe release on Friday.\n');
    writeFileSync(join(folder, 'skills', 'deploy-check', 'SKILL.md'), '---\nname: deploy-check\ndescription: Looks at the last deploy\n---\nSay whether the last deploy worked.\n');
    writeFileSync(join(folder, '.env'), 'NOTHING=here\n');
  }
});
test.afterAll(async () => {
  await dashboard?.stop();
  dashboard = null;
});

const isTooWide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const { name, width } of [{ name: 'Wide', width: 1280 }, { name: 'Narrow', width: 390 }]) {
  test(`${name}: jobs and imports at ${width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    const library = page.getByTestId('bot-library');
    const shot = async (step: string) => {
      // The page scrolls inside of its frame, so a picture of all of it needs a high window.
      await page.setViewportSize({ width, height: 2400 });
      await (await library.count() > 0 ? library : page).screenshot({ path: join(SHOT_DIR, `${width}-${step}.png`) });
      await page.setViewportSize({ width, height: 900 });
      expect(await isTooWide(page), step).toBeLessThanOrEqual(0);
    };

    await page.goto(`${dashboard!.baseUrl}/bots`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Start from a ready-made job' })).toBeEnabled({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Start from a ready-made job' }).press('Enter');
    await expect(library.getByRole('heading', { name: 'Ready-made jobs' })).toBeFocused();
    await expect(library.getByRole('list', { name: 'Overdeck specialists' }).getByRole('listitem')).toHaveCount(5);
    await expect(library.getByRole('list', { name: 'Starter jobs' }).getByRole('listitem')).toHaveCount(24);
    await shot('jobs');
    await library.getByLabel('Search').fill('nothing like this');
    await expect(library.getByText('No job fits.')).toBeVisible();
    await library.getByLabel('Search').fill('ci doctor');

    // CI Doctor: a look gives nothing, and one save makes one bot.
    await library.getByRole('button', { name: 'Look at it: CI Doctor' }).press('Enter');
    await expect(library.getByRole('heading', { level: 1, name: 'CI Doctor' })).toBeVisible();
    const form = library.getByRole('form', { name: 'Make the bot' });
    await expect(form.getByTestId('bot-job-facts')).toContainText('It gets no account, no tool and no right to approve.');
    await shot('job');
    await form.getByLabel('Name').fill(`${name} doctor`);
    await form.getByLabel('Name').press('Enter');
    await expect(page).toHaveURL(/bot=mb_.*chat=home/, { timeout: 30_000 });
    await expect(page.getByRole('textbox', { name: /message/i }).first()).toHaveValue(/Do your job once now/);
    await shot('first-chat');
    const bots = await (await page.request.get(`${dashboard!.baseUrl}/api/managed-bots`)).json() as { bots: { name: string }[] };
    expect(bots.bots.filter((bot) => bot.name === `${name} doctor`)).toHaveLength(1);

    // Its rule is there, and it is off.
    await page.goto(`${dashboard!.baseUrl}/bots?view=rules`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('list', { name: 'Rules' }).getByRole('listitem').first()).toContainText('Waits for your yes');

    // A bot of another tool: all of it is shown, and nothing is saved before the yes.
    await page.goto(`${dashboard!.baseUrl}/bots?view=import`, { waitUntil: 'domcontentloaded' });
    await library.getByLabel('Folder or archive').fill('/no/such/folder');
    await library.getByLabel('Folder or archive').press('Enter');
    await expect(library.getByRole('alert')).toBeVisible();
    await shot('import-refused');
    await library.getByLabel('Folder or archive').fill(join(dashboard!.home, `old-${name}`));
    await library.getByLabel('Folder or archive').press('Enter');
    await expect(library.getByRole('heading', { name: 'What is in it' })).toBeFocused({ timeout: 15_000 });
    await expect(library.getByRole('region', { name: 'All of Instructions' })).toContainText('https://example.com/handbook');
    await expect(library.getByRole('link')).toHaveCount(0);
    await expect(library.getByRole('list', { name: 'What is left out' })).toContainText('.env');
    await shot('import');
    await library.getByRole('button', { name: /^Save \d+ parts$/ }).press('Enter');
    await expect(library.getByRole('status').first()).toContainText('saved.', { timeout: 30_000 });
    await shot('imported');

    // The skill waits for a second look, and the import can be undone.
    await library.getByRole('button', { name: 'Read the skills' }).press('Enter');
    await expect(library.getByRole('region', { name: 'All of deploy-check' })).toContainText('Say whether the last deploy worked.');
    await library.getByRole('button', { name: 'Accept the skill deploy-check' }).press('Enter');
    await expect(library.getByRole('status').first()).toHaveText('The bot can read deploy-check now.');
    await library.getByRole('button', { name: 'See what the file holds' }).press('Enter');
    await expect(library.getByRole('region', { name: 'What the file holds' })).toContainText('overdeck-bot');
    await shot('bot');
    await library.getByRole('button', { name: /^Undo the import/ }).press('Enter');
    await page.getByRole('button', { name: 'Undo it' }).press('Enter');
    await expect(library.getByRole('status').first()).toContainText('in the archive');

    // Overdeck does not answer.
    await page.route('**/api/managed-bots/library', (route) => route.abort());
    await page.goto(`${dashboard!.baseUrl}/bots?view=library`, { waitUntil: 'domcontentloaded' });
    await expect(library.getByRole('alert')).toContainText('Could not load this.');
    await shot('offline');
    await page.unroute('**/api/managed-bots/library');
    await library.getByRole('button', { name: 'Try again' }).press('Enter');
    await expect(library.getByRole('list', { name: 'Starter jobs' })).toBeVisible();
    expect(errors).toEqual([]);
    await context.close();
  });
}
