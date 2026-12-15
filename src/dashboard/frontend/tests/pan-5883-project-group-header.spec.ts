// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-5883 (playwright-hover.ac1-3): in the All projects deck, a grouped
 * Inbox project header's button shows a hover affordance and, on click or
 * Enter, opens that project's deck. `/api/registered-projects` and
 * `/api/conversations` are mocked so a feature workspace's own project-free
 * sandbox still has a real project to navigate to; every other endpoint is
 * answered by the real running server.
 */
import { expect, test, type Page } from '@playwright/test';

const DASHBOARD_URL = process.env['DASHBOARD_URL'] ?? 'http://localhost:3010';
const SHOT_DIR = 'test-results/pan-5883';

function mockRegisteredProjects(page: Page) {
  return page.route('**/api/registered-projects', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ key: 'od-registry', name: 'overdeck', path: '/workspaces/overdeck' }]),
    });
  });
}

function mockConversations(page: Page) {
  return page.route('**/api/conversations', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{
        id: 1,
        name: 'pan5883-fixture',
        tmuxSession: 'conv-pan5883-fixture',
        status: 'ended',
        cwd: '/workspaces/overdeck',
        projectKey: 'od-registry',
        issueId: null,
        createdAt: '2026-12-01T00:00:00Z',
        endedAt: null,
        lastAttachedAt: null,
        sessionAlive: false,
        title: 'PAN-5883 fixture',
      }]),
    });
  });
}

async function openAllProjectsDeck(page: Page) {
  await mockRegisteredProjects(page);
  await mockConversations(page);
  await page.goto(`${DASHBOARD_URL}/command-deck/__all-projects__`);
  const button = page.getByRole('button', { name: 'Open overdeck project' });
  await expect(button).toBeVisible({ timeout: 20_000 });
  return button;
}

test.describe('Grouped Inbox project header opens the project (PAN-5883)', () => {
  test('hover affordance, then click opens the project', async ({ page }) => {
    const button = await openAllProjectsDeck(page);

    const resting = await button.evaluate((el) => getComputedStyle(el).backgroundColor);
    await button.hover();
    await page.waitForTimeout(200);
    const hovered = await button.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(hovered).not.toBe(resting);

    await page.getByTestId('left-conversations').screenshot({ path: `${SHOT_DIR}/project-group-header-hover.png` });

    await button.click();
    await expect(page).toHaveURL(`${DASHBOARD_URL}/command-deck/overdeck`);
    await expect(page.getByTestId('project-home')).toBeVisible({ timeout: 20_000 });
  });

  test('Enter on the focused header opens the project', async ({ page }) => {
    const button = await openAllProjectsDeck(page);

    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${DASHBOARD_URL}/command-deck/overdeck`);
    await expect(page.getByTestId('project-home')).toBeVisible({ timeout: 20_000 });
  });
});
