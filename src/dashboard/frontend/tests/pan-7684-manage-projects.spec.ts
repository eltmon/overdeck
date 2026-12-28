/**
 * PAN-7684: the page Projects against a real built dashboard with its own home
 * (never the live one) and a fresh browser context for each test: tags, saved
 * filters, sleep with Undo, the phone, and the keyboard alone. happy-dom lays
 * nothing out, so the sizes and the scrolling are proven here.
 * `npm run build` first: the fixture serves dist.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);
// One server holds the tags, the filters and the sleep of every test here.
test.describe.configure({ mode: 'serial' });
// Wide enough for the columns beside the left column and the feed.
test.use({ screenshot: 'only-on-failure', viewport: { width: 1680, height: 1000 } });

/** The server has to scan before the first list shows. */
const SOON = { timeout: 30_000 };
const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet', 'Kilo', 'Lima'];
const keyOf = (name: string) => `${name.toLowerCase()}-key`;

let root = '';
let dashboard: IsolatedDashboard | undefined;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  root = mkdtempSync(join(tmpdir(), 'pan-7684-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const projects = NAMES.map((name, index) => {
    mkdirSync(join(root, keyOf(name)));
    return `  ${keyOf(name)}:\n    name: ${name}\n    path: ${join(root, keyOf(name))}\n    issue_prefix: ${name.slice(0, 3).toUpperCase()}\n    github_repo: ${index % 2 ? 'acme' : 'other'}/${name.toLowerCase()}\n`;
  });
  writeFileSync(join(home, 'projects.yaml'), `projects:\n${projects.join('')}`);
  dashboard = await startIsolatedDashboard({ home, env: { HOME: join(root, 'user-home') } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
});

interface Personal { stars: string[]; asleep: Record<string, number>; tags: Record<string, string[]>; filters: Array<{ name: string }> }

async function personal(): Promise<Personal> {
  const response = await fetch(`${dashboard!.baseUrl}/api/registered-projects/personal`);
  if (!response.ok) throw new Error(`personal answered ${response.status}`);
  return await response.json() as Personal;
}
const asleepNow = async () => Object.keys((await personal()).asleep).sort();

async function openProjects(page: Page, search = ''): Promise<void> {
  await page.goto(`${dashboard!.baseUrl}/projects${search}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('table', { name: 'Projects' })).toBeVisible(SOON);
}
const row = (page: Page, name: string) => page.getByTestId(`projects-row-${keyOf(name)}`);
const rows = (page: Page) => page.locator('[data-testid^="projects-row-"]');
const bar = (page: Page) => page.getByRole('toolbar', { name: 'Selected projects' });
const pick = async (page: Page, ...names: string[]) => { for (const name of names) await page.getByRole('checkbox', { name: `Select ${name}`, exact: true }).check(); };

test('tags three projects and keeps a filter over a reload', async ({ page }, testInfo) => {
  await openProjects(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('12 projects.');
  await expect(rows(page)).toHaveCount(12);

  await pick(page, 'Alpha', 'Bravo', 'Charlie');
  await expect(bar(page).getByRole('status')).toHaveText('3 selected');
  await bar(page).getByRole('button', { name: 'Add a tag' }).click();
  await page.getByLabel('Tag to add').fill('payments');
  await page.keyboard.press('Enter');
  await expect(page.getByText('payments added to 3 projects.')).toBeVisible();
  await expect(row(page, 'Bravo')).toContainText('payments');

  await page.getByRole('group', { name: 'Tags' }).getByRole('button', { name: /^payments/ }).click();
  await expect(rows(page)).toHaveCount(3);
  await expect(page).toHaveURL(/\/projects\?tag=payments$/);
  await page.getByRole('button', { name: 'Save this filter' }).click();
  await page.getByLabel('Name of the filter').fill('Money');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await personal()).filters.map(({ name }) => name)).toEqual(['Money']);
  await page.screenshot({ path: testInfo.outputPath('filtered.png') });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(rows(page)).toHaveCount(3, SOON);
  await openProjects(page);
  await expect(rows(page)).toHaveCount(12);
  await page.getByRole('group', { name: 'Saved filters' }).getByRole('button', { name: /^Money/ }).click();
  await expect(rows(page)).toHaveCount(3);
});

test('puts projects to sleep, takes it back for those only, and wakes one', async ({ page, context }, testInfo) => {
  await openProjects(page);
  await pick(page, 'Lima');
  await bar(page).getByRole('button', { name: 'Put to sleep' }).click();
  await expect(page.getByText('1 project put to sleep.')).toBeVisible();
  await expect(row(page, 'Lima')).toContainText('while asleep');

  await pick(page, 'Alpha', 'Delta');
  await bar(page).getByRole('button', { name: 'Put to sleep' }).click();
  await expect(page.getByText('2 projects put to sleep. 1 was asleep already.')).toBeVisible();
  await expect(page.getByText('Automatic merges, reviews and close-outs wait there until you wake them.').first()).toBeVisible();
  expect(await asleepNow()).toEqual(['alpha-key', 'delta-key', 'lima-key']);
  await page.screenshot({ path: testInfo.outputPath('asleep.png') });
  await page.getByRole('listitem').filter({ hasText: '2 projects put to sleep.' }).getByRole('button', { name: 'Undo' }).click();
  await expect.poll(asleepNow).toEqual(['lima-key']);
  await expect(page.getByText('2 projects woken up.')).toBeVisible();

  // The switcher finds it only by its name; opening it checks it without waking it for good.
  const other = await context.newPage();
  await other.goto(`${dashboard!.baseUrl}/command-deck/Echo`, { waitUntil: 'domcontentloaded' });
  await expect(other.getByTestId('project-switcher')).toContainText('Echo', SOON);
  await other.getByTestId('project-switcher').click();
  await expect(other.getByTestId('project-switcher-row-Kilo')).toBeVisible(SOON);
  await expect(other.getByTestId('project-switcher-row-Lima')).toHaveCount(0);
  await other.getByTestId('project-switcher-filter').fill('lima');
  await expect(other.getByTestId('project-switcher-row-Lima')).toContainText('asleep');
  await other.keyboard.press('Enter');
  await expect(other.getByText('Asleep when no page shows it')).toBeVisible(SOON);
  await openProjects(page);
  await expect(row(page, 'Lima')).toContainText('asleep, still checked: it is open on a page', SOON);
  expect(await asleepNow()).toEqual(['lima-key']);

  await other.getByRole('button', { name: 'Wake up' }).click();
  await expect(other.getByText('Asleep when no page shows it')).toHaveCount(0, SOON);
  expect(await asleepNow()).toEqual([]);
  await other.close();
});

test('works with the keyboard alone, from the switcher on', async ({ page }) => {
  await page.goto(`${dashboard!.baseUrl}/command-deck/Echo`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('project-switcher')).toContainText('Echo', SOON);
  await page.getByTestId('project-switcher').focus();
  await page.keyboard.press('Enter');
  await page.getByTestId('project-switcher-manage-projects').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('table', { name: 'Projects' })).toBeVisible(SOON);

  /** Goes on with Tab alone until the control has the focus. */
  const tabTo = async (name: string) => {
    const focused = () => page.evaluate(() => {
      const el = document.activeElement;
      return el?.getAttribute('aria-label') ?? el?.textContent ?? '';
    });
    for (let step = 0; step < 150; step += 1) {
      if (await focused() === name) return;
      await page.keyboard.press('Tab');
    }
    throw new Error(`Tab does not reach "${name}"`);
  };
  await tabTo('Filter projects');
  await page.keyboard.type('golf');
  await expect(rows(page)).toHaveCount(1);
  await tabTo('Select Golf');
  await page.keyboard.press('Space');
  await tabTo('Put to sleep');
  await page.keyboard.press('Enter');
  await expect.poll(asleepNow).toEqual(['golf-key']);
  await tabTo('Wake up');
  await page.keyboard.press('Enter');
  await expect.poll(asleepNow).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(bar(page)).toHaveCount(0);
});

test.describe('390 px', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('nothing scrolls sideways, and the tags and the check time stand below the name', async ({ page }, testInfo) => {
    // The server here never reaches GitHub, so it knows no check time.
    const now = Date.now();
    const facts = { issues: { at: now - 2 * 24 * 60 * 60_000, failure: null } };
    await page.route('**/api/registered-projects/freshness', (route) => route.fulfill({
      json: { asOf: now, projects: NAMES.map((name) => ({ key: keyOf(name), repositories: [], gap: null, plan: null, facts })) },
    }));
    await openProjects(page, '?tag=payments');
    await expect(rows(page)).toHaveCount(3);
    await expect(row(page, 'Alpha')).toContainText('checked 2 days ago');
    await page.getByRole('checkbox', { name: 'Select Alpha' }).tap();
    await expect(bar(page)).toBeVisible();
    await bar(page).getByRole('button', { name: 'More' }).tap();
    await page.screenshot({ path: testInfo.outputPath('phone.png') });

    const problems = await page.evaluate(() => {
      const found: string[] = [];
      const wide = (el: Element, name: string) => { if (el.scrollWidth > el.clientWidth) found.push(`${name} scrolls sideways by ${el.scrollWidth - el.clientWidth} px`); };
      wide(document.documentElement, 'the document');
      const list = document.querySelector('[data-testid="projects-page"]')!;
      wide(list, 'the page');
      for (const el of list.querySelectorAll('button, input, [role="row"], [role="toolbar"]')) {
        const box = el.getBoundingClientRect();
        if (box.width > 0 && (box.left < -0.5 || box.right > 390.5)) found.push(`"${el.getAttribute('aria-label') ?? el.textContent}" ends outside the screen`);
      }
      for (const el of list.querySelectorAll('[role="row"][data-testid]')) {
        const name = el.querySelector('button[title] .font-medium')!.getBoundingClientRect();
        for (const word of ['payments', 'checked']) {
          const part = [...el.querySelectorAll('span.block.truncate')].find((span) => span.textContent!.includes(word));
          if (!part) found.push(`${el.getAttribute('data-testid')} does not show "${word}"`);
          else if (part.getBoundingClientRect().top < name.bottom - 0.5) found.push(`"${word}" is not below the name`);
          else if (part.getBoundingClientRect().bottom > el.getBoundingClientRect().bottom + 0.5) found.push(`"${word}" is cut off`);
        }
      }
      return found;
    });
    expect(problems).toEqual([]);
    for (const name of ['Select Alpha', 'Select all projects that match']) {
      const target = (await page.getByRole('checkbox', { name }).locator('..').boundingBox())!;
      expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);
    }
  });
});
