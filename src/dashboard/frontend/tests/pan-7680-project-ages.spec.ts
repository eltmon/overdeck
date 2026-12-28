/**
 * The ages below the metadata line of a project Home, and Refresh now, in a
 * real browser (PAN-7680). Vitest applies no module CSS, so the place of the
 * line and its wrapping are proven here.
 *
 * Runs against an isolated dashboard; `npm run build` first.
 */
import { expect, test, type Page } from '@playwright/test';
import type { ProjectFreshness } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { HOME, openSeededHome, PROJECT_KEY } from './fixtures/project-home.js';

test.setTimeout(120_000);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FAILURE = { reason: 'getaddrinfo ENOTFOUND api.github.com', since: null };

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

function project(ages: { issues: number; pullRequests: number }, failure: typeof FAILURE | null = null): ProjectFreshness {
  const now = Date.now();
  return {
    key: PROJECT_KEY,
    repositories: ['eltmon/overdeck', 'eltmon/overdeck-knowledge'],
    gap: null,
    plan: { kind: 'regular', reason: 'starred', everyMs: 30 * MINUTE },
    facts: {
      issues: { at: now - ages.issues, failure: null },
      pullRequests: { at: now - ages.pullRequests, failure },
      main: { at: now - ages.pullRequests, failure: null, branch: 'main', changedAt: now - 35 * MINUTE },
    },
  };
}

/** The server's answers. `refresh` gives what the project is afterwards. */
async function serveAges(page: Page, first: ProjectFreshness, refresh: () => Promise<{ project: ProjectFreshness; refreshed: boolean }>): Promise<void> {
  let current = first;
  await page.route('**/api/registered-projects/freshness', (route) => route.fulfill({ json: { asOf: Date.now(), projects: [current] } }));
  await page.route('**/api/registered-projects/refresh', async (route) => {
    const answer = await refresh();
    current = answer.project;
    await route.fulfill({ json: answer });
  });
}

for (const width of [1280, 390]) {
  test(`shows the ages and refreshes them at ${width} px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    let finish = (): void => undefined;
    const asked = new Promise<void>((resolve) => { finish = resolve; });
    await serveAges(page, project({ issues: 2 * DAY, pullRequests: 2 * MINUTE }), async () => {
      await asked;
      return { project: project({ issues: 0, pullRequests: 0 }), refreshed: true };
    });
    await openSeededHome(page, dashboard.baseUrl, { theme: 'light' });

    const line = page.getByTestId('project-freshness');
    await expect(line.getByText('Issues checked 2 days ago')).toBeVisible();
    await expect(line.getByText('Pull requests checked 2 minutes ago')).toBeVisible();
    await expect(line.getByText('main changed 35 minutes ago')).toBeVisible();
    await expect(line).toHaveAttribute('title', /Repositories: eltmon\/overdeck, eltmon\/overdeck-knowledge\nDetails are read every 30 minutes, because you starred it\. Opening the project reads them at once\./);
    await testInfo.attach(`ages-${width}`, { body: await page.locator(`${HOME} header`).screenshot(), contentType: 'image/png' });

    const problems = await page.evaluate((selector) => {
      const home = document.querySelector<HTMLElement>(selector)!;
      const meta = home.querySelector('[data-testid="home-meta-line"]')!.getBoundingClientRect();
      const ages = home.querySelector('[data-testid="project-freshness"]')!;
      const facts = home.querySelector('[aria-label="Project facts"]')!.getBoundingClientRect();
      const box = ages.getBoundingClientRect();
      const found: string[] = [];
      if (box.top < meta.bottom - 0.5) found.push(`covers the metadata line: ${box.top} < ${meta.bottom}`);
      if (facts.top < box.bottom - 0.5) found.push(`covers the facts: ${facts.top} < ${box.bottom}`);
      if (home.scrollWidth > home.clientWidth) found.push(`Home scrolls sideways by ${home.scrollWidth - home.clientWidth} px`);
      for (const el of ages.querySelectorAll('*')) {
        if (el.getBoundingClientRect().right > box.right + 0.5) found.push(`"${el.textContent}" ends outside the line`);
      }
      return found;
    }, HOME);
    expect(problems).toEqual([]);

    await line.getByRole('button', { name: 'Refresh now' }).click();
    await expect(line.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    finish();
    await expect(line.getByText('Issues and pull requests checked just now')).toBeVisible();
    await expect(line.getByRole('button', { name: 'Refresh now' })).toBeEnabled();
  });

  test(`says at ${width} px why a project could not be checked, below the ages`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const stuck: ProjectFreshness = {
      ...project({ issues: 2 * DAY, pullRequests: 2 * DAY }, FAILURE),
      gap: 'failed',
      problem: { kind: 'too-many-pull-requests', reason: 'more than 1000 open pull requests; not tracked', about: 'eltmon/overdeck-knowledge' },
    };
    // The fault comes with Refresh now: with it from the start, the facts band says so too, and the seed expects its counts.
    await serveAges(page, project({ issues: 2 * DAY, pullRequests: 2 * DAY }), async () => ({ project: stuck, refreshed: false }));
    await openSeededHome(page, dashboard.baseUrl, { theme: 'light' });
    await page.getByRole('button', { name: 'Refresh now' }).click();

    const problem = page.getByTestId('project-problem');
    await expect(problem).toContainText('eltmon/overdeck-knowledge has more than 1000 open pull requests, too many to track.');
    await expect(problem.getByRole('button', { name: 'Put to sleep' })).toBeVisible();
    await testInfo.attach(`problem-${width}`, { body: await page.locator(`${HOME} header`).screenshot(), contentType: 'image/png' });

    const problems = await page.evaluate((selector) => {
      const home = document.querySelector<HTMLElement>(selector)!;
      const ages = home.querySelector('[data-testid="project-freshness"]')!;
      const reason = home.querySelector('[data-testid="project-problem"]')!.getBoundingClientRect();
      const facts = home.querySelector('[aria-label="Project facts"]')!.getBoundingClientRect();
      const box = ages.getBoundingClientRect();
      const found: string[] = [];
      for (const el of ages.querySelectorAll(':scope > :not([data-testid="project-problem"])')) {
        const part = el.getBoundingClientRect();
        if (part.height > 0 && part.bottom > reason.top + 0.5) found.push(`covers "${el.textContent}": ${reason.top} < ${part.bottom}`);
      }
      if (reason.right > box.right + 0.5) found.push(`ends outside the line by ${reason.right - box.right} px`);
      if (facts.top < box.bottom - 0.5) found.push(`covers the facts: ${facts.top} < ${box.bottom}`);
      if (home.scrollWidth > home.clientWidth) found.push(`Home scrolls sideways by ${home.scrollWidth - home.clientWidth} px`);
      return found;
    }, HOME);
    expect(problems).toEqual([]);
  });

  test(`says at ${width} px that GitHub could not be reached`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const old = project({ issues: 2 * DAY, pullRequests: 2 * DAY }, FAILURE);
    await serveAges(page, old, async () => ({ project: old, refreshed: false }));
    await openSeededHome(page, dashboard.baseUrl, { theme: 'light' });

    const line = page.getByTestId('project-freshness');
    const failed = line.getByText('Pull requests could not be checked, last checked 2 days ago');
    await expect(failed).toBeVisible();
    await line.getByRole('button', { name: 'Refresh now' }).click();
    await expect(line.getByRole('status')).toHaveText(`Could not check: ${FAILURE.reason}`);
    await expect(failed).toBeVisible();
    await expect(line.getByText('Issues checked 2 days ago')).toBeVisible();
    expect(await failed.evaluate((el) => getComputedStyle(el).color)).not.toBe(await line.evaluate((el) => getComputedStyle(el).color));
    expect(await page.locator(HOME).evaluate((home) => home.scrollWidth - home.clientWidth)).toBe(0);
    await testInfo.attach(`failed-${width}`, { body: await page.locator(`${HOME} header`).screenshot(), contentType: 'image/png' });
  });
}
