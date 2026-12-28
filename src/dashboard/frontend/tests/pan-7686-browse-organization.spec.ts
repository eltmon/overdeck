/**
 * PAN-7686: the page of an organization on GitHub, against a real built dashboard with its own home (never the live
 * one) and a fresh browser context for each test. This file answers every question about GitHub itself, so GitHub is
 * never asked. `npm run build` first: the fixture serves dist.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);
test.describe.configure({ mode: 'serial' });

/** The server has to scan before the first deck shows. */
const SOON = { timeout: 30_000 };
const LIST = '/api/github/organizations/repositories';

let root = '';
let projectsFile = '';
let projectsBefore = '';
let dashboard: IsolatedDashboard | undefined;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  root = mkdtempSync(join(tmpdir(), 'pan-7686-'));
  const home = join(root, 'home');
  mkdirSync(home);
  mkdirSync(join(root, 'ledger'));
  projectsFile = join(home, 'projects.yaml');
  writeFileSync(projectsFile, `projects:\n  ledger:\n    name: Ledger\n    path: ${join(root, 'ledger')}\n    issue_prefix: LED\n    github_repo: acme/ledger\n`);
  dashboard = await startIsolatedDashboard({ home, env: { HOME: join(root, 'user-home') } });
  projectsBefore = readFileSync(projectsFile, 'utf-8');
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (root) rmSync(root, { recursive: true, force: true });
});

const DESCRIPTIONS = ['Takes payments and writes the receipts', null, 'A very long description that goes on about each part of the service, who runs it, and where its documents are', 'Shared build scripts'];
const LANGUAGES = ['TypeScript', 'Go', null, 'Python'];

function repository(index: number, name = `service-${index}`) {
  return {
    id: `R_${index}`, nameWithOwner: `acme/${name}`, description: DESCRIPTIONS[index % 4], language: LANGUAGES[index % 4], isArchived: false, isFork: false,
    pushedAt: new Date(Date.now() - (index + 1) * 3_600_000).toISOString(), cloneUrl: `git@github.com:acme/${name}.git`,
  };
}
const REPOSITORIES = Array.from({ length: 200 }, (_, index) => repository(
  index, index === 2 ? 'a-repository-with-a-name-that-is-much-longer-than-any-telephone-is-wide' : index === 4 ? 'ledger' : undefined,
));

interface GitHub { problem: { reason: string; message?: string; account?: string } | null; lists: string[]; resolved: string[]; created: number; stars: string[] }

/** Answers for GitHub, the check of an address and the clone. */
async function answerFor(context: BrowserContext): Promise<GitHub> {
  const gitHub: GitHub = { problem: null, lists: [], resolved: [], created: 0, stars: [] };
  await context.route('**/api/github/organizations**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/star')) {
      const { id, starred } = route.request().postDataJSON() as { id: string; starred: boolean };
      gitHub.stars = starred ? [...gitHub.stars, id] : gitHub.stars.filter((entry) => entry !== id);
      return route.fulfill({ json: { id, starred } });
    }
    if (url.pathname !== LIST) return route.fulfill({ json: { account: 'octocat', organizations: [{ login: 'acme', name: 'Acme' }] } });
    gitHub.lists.push(url.search);
    if (gitHub.problem) return route.fulfill({ json: { problem: gitHub.problem } });
    const start = Number(url.searchParams.get('after') ?? 0);
    return route.fulfill({ json: {
      account: 'octocat', organization: { login: 'acme', name: 'Acme' }, total: 200, all: 214, withheld: false, readAt: new Date().toISOString(),
      repositories: REPOSITORIES.slice(start, start + 100), next: start + 100 < 200 ? String(start + 100) : null, starredIds: gitHub.stars,
      ...(start === 0 ? { starred: REPOSITORIES.filter(({ id }) => gitHub.stars.includes(id)) } : {}),
    } });
  });
  await context.route('**/api/projects/resolve', (route) => {
    const { url } = route.request().postDataJSON() as { url: string };
    gitHub.resolved.push(url);
    const name = url.replace(/^.*\/|\.git$/g, '');
    return route.fulfill({ json: {
      mode: 'clone', key: name, name, path: `/home/op/Projects/${name}`, parentDir: '/home/op/Projects', homeDir: '/home/op', provider: 'github', repoSlug: `acme/${name}`,
      defaultBranch: 'main', remoteChecked: true, isGitRepository: true, gitRoot: null, proposedIssuePrefix: 'SER', wouldClone: true, wouldGitInit: false,
      willCreateMainWorkspace: true, registeredKeyAtPath: null, findings: [], cloneUrl: url,
    } });
  });
  await context.route('**/api/projects', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    gitHub.created += 1;
    return route.fulfill({ status: 500, json: { error: 'No test clones anything' } });
  });
  return gitHub;
}

let gitHub: GitHub;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
  gitHub = await answerFor(context);
});

test.afterEach(() => {
  expect(gitHub.created).toBe(0);
  expect(readFileSync(projectsFile, 'utf-8')).toBe(projectsBefore);
});

const rows = (page: Page) => page.locator('[data-testid^="browse-repository-"]');
const row = (page: Page, name: string) => page.getByTestId(`browse-repository-${name}`);
const search = (page: Page) => page.getByRole('searchbox', { name: 'Search the organization' });
const dialog = (page: Page) => page.getByRole('dialog');

async function openAcme(page: Page): Promise<void> {
  await page.goto(`${dashboard!.baseUrl}/projects/browse?org=acme`, { waitUntil: 'domcontentloaded' });
  await expect(rows(page).first()).toBeVisible(SOON);
}

test('from the switcher through 200 repositories to the clone form and back', async ({ page }) => {
  await page.goto(`${dashboard!.baseUrl}/command-deck/Ledger`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('project-switcher')).toContainText('Ledger', SOON);
  await page.getByTestId('project-switcher').click();
  await page.getByTestId('project-switcher-browse-organization').click();
  await expect(page).toHaveURL(/\/projects\/browse$/);
  expect(gitHub.lists).toEqual([]);
  await page.getByRole('button', { name: 'Acme', exact: true }).click();
  await expect(page).toHaveURL(/\/projects\/browse\?org=acme$/);

  await expect(rows(page)).toHaveCount(100);
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect(rows(page)).toHaveCount(200);
  await expect(page.getByRole('button', { name: 'Show more' })).toHaveCount(0);
  expect(gitHub.lists).toEqual(['?org=acme', '?org=acme&after=100']);

  await search(page).fill('service-19');
  await expect(page.getByTestId('browse-organization').getByRole('status')).toHaveText('11 found');
  await page.getByRole('button', { name: 'Star service-190' }).click();
  await page.getByRole('button', { name: 'Work on it here service-190' }).click();
  await expect(dialog(page).getByLabel('Repository URL')).toHaveValue('git@github.com:acme/service-190.git');
  await expect(dialog(page).getByRole('button', { name: 'Clone repository' })).toBeEnabled();
  expect(gitHub.resolved.at(-1)).toBe('git@github.com:acme/service-190.git');
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(page)).toHaveCount(0);

  await expect(search(page)).toHaveValue('service-19');
  await expect(rows(page)).toHaveCount(11);
  await expect(page.getByRole('button', { name: 'Unstar service-190' })).toBeVisible();
  expect(gitHub.lists).toHaveLength(2);
  expect(gitHub.stars).toEqual(['R_190']);

  await search(page).fill('');
  await row(page, 'ledger').getByRole('button', { name: 'Open ledger' }).click();
  await expect(page).toHaveURL(/\/command-deck\/Ledger$/);
});

test('an account that lost its access sees no repository any more', async ({ page }) => {
  await openAcme(page);
  gitHub.problem = { reason: 'no-access', message: 'Resource protected by organization SAML enforcement.', account: 'octocat' };
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByTestId('browse-problem')).toContainText('SAML enforcement');
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByTestId('browse-organization')).not.toContainText('service-');
  await expect(page.getByRole('button', { name: 'Open a folder' })).toBeVisible();
  await page.getByRole('button', { name: 'Paste a link' }).click();
  await expect(dialog(page).getByLabel('Repository URL')).toBeVisible();
});

test('the keyboard alone: name, search, star, the form and back', async ({ page }) => {
  await page.goto(`${dashboard!.baseUrl}/projects/browse`, { waitUntil: 'domcontentloaded' });
  const field = page.getByLabel('Name or link of an organization');
  await expect(page.getByRole('button', { name: 'Acme', exact: true })).toBeVisible(SOON);
  await page.getByRole('button', { name: 'Acme', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(field).toBeFocused();
  await page.keyboard.type('https://github.com/acme');
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveCount(100, SOON);

  await search(page).focus();
  await page.keyboard.type('service-7 script');
  await expect(rows(page).first()).toHaveAttribute('data-testid', 'browse-repository-service-7');
  // Archived, Forks, Refresh, then the first row: its star, the link and the button.
  const steps = [
    page.getByLabel('Archived'), page.getByLabel('Forks'), page.getByRole('button', { name: 'Refresh' }),
    page.getByRole('button', { name: 'Star service-7', exact: true }),
  ];
  for (const step of steps) {
    await page.keyboard.press('Tab');
    await expect(step).toBeFocused();
  }
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: 'Unstar service-7', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Look on GitHub service-7', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  const work = page.getByRole('button', { name: 'Work on it here service-7', exact: true });
  await expect(work).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog(page).getByLabel('Repository URL')).toHaveValue('git@github.com:acme/service-7.git');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(work).toBeFocused();
});

for (const theme of ['light', 'dark'] as const) {
  test.describe(theme, () => {
    test.beforeEach(({ context }) => context.addInitScript((value) => {
      localStorage.setItem('overdeck.ui.appearance', value);
      localStorage.setItem('overdeck.ui.theme', value);
    }, theme));

    test(`${theme}: the page on a desk`, async ({ page }, testInfo) => {
      gitHub.stars = ['R_150', 'R_3'];
      await openAcme(page);
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
      await page.screenshot({ path: testInfo.outputPath(`browse-desk-${theme}.png`) });
    });

    test.describe('390 px', () => {
      test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

      test(`${theme}: every row and button is inside the screen`, async ({ page }, testInfo) => {
        gitHub.stars = ['R_3'];
        await openAcme(page);
        const browse = page.getByTestId('browse-organization');
        const outside = () => browse.evaluate((el) => [...el.querySelectorAll('li, button, a, input, p, h1, h2')]
          .filter((part) => { const box = part.getBoundingClientRect(); return box.width > 0 && (box.left < 0 || box.right > 390); })
          .map((part) => `${part.tagName} ${part.textContent?.slice(0, 40)}`));
        expect(await rows(page).count()).toBeGreaterThanOrEqual(100);
        expect(await outside()).toEqual([]);
        expect(await browse.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        await page.screenshot({ path: testInfo.outputPath(`browse-390-${theme}.png`) });

        await search(page).fill('zzz');
        await expect(page.getByText('Nothing found. Archived and forks are not searched.')).toBeVisible();
        expect(await outside()).toEqual([]);
        gitHub.problem = { reason: 'no-access', message: `See https://github.com/orgs/acme/sso?authorization_request=${'A1'.repeat(60)}`, account: 'octocat' };
        await page.getByRole('button', { name: 'Refresh' }).tap();
        await expect(page.getByTestId('browse-problem')).toBeVisible();
        expect(await outside()).toEqual([]);
        await page.screenshot({ path: testInfo.outputPath(`browse-390-${theme}-no-access.png`) });
      });
    });
  });
}
