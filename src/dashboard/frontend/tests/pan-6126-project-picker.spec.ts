// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-6126 (WI-5, AC-1) — browser capture of the Home composer's project
 * picker and the left column's project switcher: both menus must render the
 * same shape of row (ProjectMark, name, status word, star). This is a one-time
 * UAT screenshot capture, like most specs in this directory; it is not added
 * to the test:playwright CI list. Runs in an isolated browser context (never
 * a shared profile) against a dashboard built from this branch.
 */
import { test, expect } from '@playwright/test';

const BASE = process.env.OVERDECK_DASHBOARD_URL ?? 'http://127.0.0.1:3011';

const REGISTERED_PROJECTS = [
  { key: 'alpha', name: 'Alpha', path: '/p/alpha', githubRepo: 'acme/alpha', owner: 'acme' },
  { key: 'beta', name: 'Beta', path: '/p/beta', githubRepo: 'zen/beta', owner: 'zen' },
];

const RESOURCE_ALLOCATED = [
  { issueId: 'ALP-1', projectName: 'Alpha' },
  { issueId: 'BET-1', projectName: 'Beta' },
];

const STATUS_WORD_RE = /^(\d+ working|\d+ in review|idle)$/;

test('Home picker and project switcher render the same row shape', async ({ browser }, testInfo) => {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
  });
  await context.route('**/api/registered-projects', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(REGISTERED_PROJECTS) });
  });
  await context.route('**/api/registered-projects/personal', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stars: ['beta'], lastUsed: {}, open: [] }) });
  });
  await context.route('**/api/issues/resource-allocated*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(RESOURCE_ALLOCATED) });
  });

  const page = await context.newPage();
  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });

    await page.getByTestId('home-composer-project').click();
    const homeMenu = page.getByRole('menu', { name: 'Choose a project' });
    await expect(homeMenu).toBeVisible({ timeout: 15_000 });

    const homeRows = homeMenu.locator('[data-testid^="home-project-row-"]');
    await expect(homeRows).toHaveCount(2);
    const homeStatuses = homeMenu.locator('[data-testid^="project-status-"]');
    await expect(homeStatuses).toHaveCount(2);
    for (const text of await homeStatuses.allTextContents()) expect(text).toMatch(STATUS_WORD_RE);
    for (const row of await homeRows.all()) {
      await expect(row.locator('span[aria-hidden="true"]').first()).toBeVisible();
    }
    // The star stands beside the row's button (PAN-7679).
    await expect(homeRows.first()).toHaveAttribute('data-testid', 'home-project-row-beta');
    await expect(homeMenu.getByRole('menuitemcheckbox', { name: 'Unstar Beta' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('home-picker.png') });

    await page.keyboard.press('Escape');
    await expect(homeMenu).toBeHidden();

    await page.getByTestId('project-switcher').click();
    const switcherMenu = page.getByTestId('project-switcher-menu');
    await expect(switcherMenu).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('project-switcher-row-Alpha')).toBeVisible();
    await expect(page.getByTestId('project-switcher-row-Beta')).toBeVisible();

    const switcherRows = switcherMenu.locator('[data-testid^="project-switcher-row-"]');
    const switcherStatuses = switcherMenu.locator('[data-testid^="project-status-"]');
    await expect(switcherStatuses).toHaveCount(2);
    for (const text of await switcherStatuses.allTextContents()) expect(text).toMatch(STATUS_WORD_RE);
    for (const row of await switcherRows.all()) {
      await expect(row.locator('span[aria-hidden="true"]').first()).toBeVisible();
    }
    await expect(switcherMenu.getByRole('button', { name: 'Unstar Beta' })).toBeVisible();
    await expect(switcherMenu.getByRole('button', { name: 'Star Alpha' })).toBeVisible();
    await switcherMenu.screenshot({ path: testInfo.outputPath('project-switcher.png') });
  } finally {
    await context.close();
  }
});
