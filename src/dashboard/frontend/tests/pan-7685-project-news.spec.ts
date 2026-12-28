/**
 * PAN-7685: what changed in a project since the person was there, against a real built dashboard with its own home
 * (never the live one) and a fresh browser context for each test. `npm run build` first: the fixture serves dist.
 * The layout tests answer the news themselves; the visit test uses the real server.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NewsPull, ProjectNews, ProjectNewsBody } from '@overdeck/contracts';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

/** The server has to scan before the first deck shows. */
const SOON = { timeout: 30_000 };
const NEWS = '/api/registered-projects/news';
const HOUR = 60 * 60_000;
const NAMES = ['Alpha', 'Bravo', 'A project with a name that is much longer than any row or tile has room for'];
const keyOf = (index: number) => `project-${index}`;

let root = '';
let dashboard: IsolatedDashboard | undefined;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  root = mkdtempSync(join(tmpdir(), 'pan-7685-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const projects = NAMES.map((name, index) => {
    mkdirSync(join(root, keyOf(index)));
    return `  ${keyOf(index)}:\n    name: ${name}\n    path: ${join(root, keyOf(index))}\n    issue_prefix: P${index}X\n    github_repo: acme/repo-${index}\n`;
  });
  writeFileSync(join(home, 'projects.yaml'), `projects:\n${projects.join('')}`);
  dashboard = await startIsolatedDashboard({ home, env: { HOME: join(root, 'user-home') } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

async function start(page: Page, mode: 'simple' | 'advanced'): Promise<void> {
  await page.addInitScript((value) => {
    localStorage.setItem('overdeck:ui-mode', value);
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  }, mode);
}

async function serverNews(key: string): Promise<ProjectNews> {
  const response = await fetch(`${dashboard!.baseUrl}${NEWS}`);
  if (!response.ok) throw new Error(`news answered ${response.status}`);
  return (await response.json() as ProjectNewsBody).projects.find((project) => project.key === key)!;
}

/** Every project has the longest news there is. */
function longNews(): ProjectNews[] {
  const now = Date.now();
  const pulls = (count: number): NewsPull[] => Array.from({ length: count }, (_, i) => ({
    repository: 'acme/repository-with-a-long-name', number: 1_000 + i, title: `A pull request with a title that goes on and on, number ${i}, longer than a phone is wide`, url: `https://github.com/acme/x/pull/${i}`, at: now,
  }));
  return NAMES.map((_, index) => ({
    key: keyOf(index), repositories: ['acme/a', 'acme/b', 'acme/c'], quietMain: false, since: { lookedAtMs: now - 30 * HOUR, seenToMs: now - 30 * HOUR }, seenToMs: now,
    merges: { count: 134, atLeast: true, knownFromMs: now - HOUR, href: 'https://github.com/search?merged' }, reviews: { count: 25, href: 'https://github.com/search?open' },
    unread: ['acme/c'], checkedAtMs: now - 5 * HOUR, pulls: { merges: pulls(20), reviews: pulls(20) },
  }));
}

async function answerLongNews(page: Page): Promise<void> {
  await page.route(`**${NEWS}*`, (route) => {
    const project = new URL(route.request().url()).searchParams.get('project');
    return route.fulfill({ json: { asOf: Date.now(), projects: longNews().filter(({ key }) => project === null || key === project) } });
  });
}

/** Without any work Simple Home shows its first-start page, which has no news. */
async function seedOneIssue(page: Page): Promise<void> {
  const now = new Date().toISOString();
  const issue = {
    id: 'P0X-1', identifier: 'P0X-1', title: 'Just filed', description: '', status: 'Todo', canonicalStatus: 'todo', state: 'todo',
    priority: 3, labels: [], url: 'https://github.test/issues/1', source: 'github', createdAt: now, updatedAt: now,
  };
  const data = { sequence: 1, timestamp: now, agents: [], specialists: [], derivedIssueStates: [], backendPanes: [], issues: [issue] };
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.addInitScript((entry) => localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry)), { data, timestamp: now, issuesStripped: false });
}

/** No sideways scroll, and none of `boxes` overlaps another or leaves the window. */
async function expectTidy(page: Page, selector: string): Promise<void> {
  const width = page.viewportSize()!.width;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  const boxes = await page.locator(selector).evaluateAll((elements) => elements.map((el) => {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    return { left, right, top, bottom };
  }));
  expect(boxes.length).toBeGreaterThan(0);
  for (const [index, box] of boxes.entries()) {
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(width);
    for (const other of boxes.slice(index + 1)) {
      const apart = box.right <= other.left + 0.5 || other.right <= box.left + 0.5 || box.bottom <= other.top + 0.5 || other.bottom <= box.top + 0.5;
      expect(apart, `${JSON.stringify(box)} and ${JSON.stringify(other)}`).toBe(true);
    }
  }
}

test('a page that nobody touches stores no look, a click stores one, and a reload keeps the visit', async ({ page }) => {
  await start(page, 'advanced');
  await page.goto(`${dashboard!.baseUrl}/command-deck/Alpha`, { waitUntil: 'domcontentloaded' });
  const line = page.getByTestId('project-news');
  await expect(line).toContainText('Your first visit.', SOON);
  await page.waitForTimeout(1_500);
  expect((await serverNews(keyOf(0))).since).toBeNull();

  const clickedAt = Date.now();
  await line.click({ position: { x: 2, y: 2 } });
  await expect.poll(async () => (await serverNews(keyOf(0))).since?.lookedAtMs ?? 0).toBeGreaterThanOrEqual(clickedAt);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(line).toContainText('Your first visit.', SOON);
  // Only the project that was on the screen.
  expect((await serverNews(keyOf(1))).since).toBeNull();
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test.describe(`${viewport.width} px`, () => {
    test.use({ viewport });

    test('the project page shows long news and its list', async ({ page }, testInfo) => {
      await start(page, 'advanced');
      await answerLongNews(page);
      await page.goto(`${dashboard!.baseUrl}/command-deck/Alpha`, { waitUntil: 'domcontentloaded' });
      const button = page.getByRole('button', { name: /^at least 134 merges since you were here/ });
      await expect(button).toBeVisible(SOON);
      await button.click();
      await expect(page.getByTestId('project-news').getByRole('listitem')).toHaveCount(21);
      await expectTidy(page, '[data-testid="project-news"] li, [data-testid="project-news"] > div button, [data-testid="project-news"] > div span[title]');
      await page.screenshot({ path: testInfo.outputPath('project-page.png') });
    });

    test('the switcher cuts long news off, and a link leaves the menu open', async ({ page, context }, testInfo) => {
      await start(page, 'advanced');
      await answerLongNews(page);
      await context.route('https://github.com/**', (route) => route.fulfill({ body: 'GitHub' }));
      await page.goto(`${dashboard!.baseUrl}/command-deck/Alpha`, { waitUntil: 'domcontentloaded' });
      if (viewport.width < 600) await page.getByRole('button', { name: 'Open navigation' }).click(SOON);
      await page.getByTestId('project-switcher').click(SOON);
      const menu = page.getByTestId('project-switcher-menu');
      const lines = menu.getByTestId('project-news-links');
      await expect(lines).toHaveCount(NAMES.length, SOON);
      await expectTidy(page, '[data-testid="project-switcher-menu"] [data-testid="project-news-links"], [data-testid^="project-switcher-row-"]');
      expect(await menu.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: testInfo.outputPath('switcher.png') });

      const opened = context.waitForEvent('page');
      await lines.nth(1).getByRole('link').first().click();
      expect((await opened).url()).toBe('https://github.com/search?open');
      await expect(menu).toBeVisible();
      await expect(page).toHaveURL(/\/command-deck\/Alpha$/);
    });

    test('Advanced Home shows long news on its tiles', async ({ page }, testInfo) => {
      await start(page, 'advanced');
      await answerLongNews(page);
      await page.goto(dashboard!.baseUrl, { waitUntil: 'domcontentloaded' });
      const lines = page.getByTestId('home-projects').getByTestId('project-news-links');
      await expect(lines).toHaveCount(NAMES.length, SOON);
      await lines.first().scrollIntoViewIfNeeded();
      await expectTidy(page, '[data-testid="home-projects"] [data-testid="project-news-links"], [data-testid^="home-project-"]:is(button)');
      await page.screenshot({ path: testInfo.outputPath('advanced-home.png') });
    });

    test('Simple Home shows long news in its section, and a name opens the project page', async ({ page }, testInfo) => {
      await start(page, 'simple');
      await answerLongNews(page);
      await seedOneIssue(page);
      await page.goto(dashboard!.baseUrl, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-component="simple-home-page"]')).toBeVisible(SOON);
      const section = page.getByRole('region', { name: 'Since you were there' });
      await expect(section.getByTestId('project-news-links')).toHaveCount(2, SOON);
      await expectTidy(page, '#home-project-news [data-testid="project-news-links"], #home-project-news [data-testid^="home-news-"] > button');
      await section.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath('simple-home.png') });
      await section.getByRole('button', { name: 'Alpha' }).click();
      await expect(page.getByTestId('project-news')).toBeVisible(SOON);
    });
  });
}
