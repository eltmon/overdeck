// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-5679 (host-wiring.ac4): clicking a project's name on a Merge train
 * card opens that project's page, on both the Flywheel rail and the
 * Awaiting Merge section. `/api/merge-train/board` and
 * `/api/registered-projects` are mocked so a feature workspace's own
 * project-free sandbox still has a real project to navigate to; every other
 * endpoint is answered by the real running server.
 */
import { expect, test, type Page } from '@playwright/test';

const DASHBOARD_URL = process.env['DASHBOARD_URL'] ?? 'http://localhost:3010';

function mockBoard(page: Page) {
  return page.route('**/api/merge-train/board', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        masterEnabled: true,
        projects: [{
          projectKey: 'od-registry',
          projectName: 'overdeck',
          repo: 'eltmon/overdeck',
          forge: 'github',
          polyrepo: null,
          enabled: true,
          override: null,
          mode: 'auto',
          cooldownMinutes: 5,
          window: null,
          notices: [],
          strikes: [],
          recent: [],
          batches: [],
          cars: [{ issueId: 'PAN-1', state: 'cooldown', liveBatch: null, title: 'Fixture car' }],
        }],
      }),
    });
  });
}

function mockRegisteredProjects(page: Page) {
  return page.route('**/api/registered-projects', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ key: 'od-registry', name: 'overdeck', path: '/workspaces/overdeck' }]),
    });
  });
}

async function clickProjectNameAndVerify(page: Page, path: string) {
  await mockBoard(page);
  await mockRegisteredProjects(page);
  await page.goto(`${DASHBOARD_URL}${path}`);
  const nameButton = page.getByTestId('merge-train-project-name-od-registry');
  await expect(nameButton).toBeVisible({ timeout: 20_000 });
  await nameButton.click();
  await expect(page).toHaveURL(`${DASHBOARD_URL}/command-deck/overdeck`);
  await expect(page.getByTestId('project-home')).toBeVisible({ timeout: 20_000 });
}

test.describe('Merge train card opens the project (PAN-5679)', () => {
  test('on the Flywheel page', async ({ page }) => {
    await clickProjectNameAndVerify(page, '/flywheel');
  });

  test('on the Awaiting Merge page', async ({ page }) => {
    await clickProjectNameAndVerify(page, '/awaiting-merge');
  });
});
