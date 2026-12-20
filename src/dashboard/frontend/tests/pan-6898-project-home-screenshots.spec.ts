// playwright-ci: exclude PAN-6898: captures PR evidence, asserts nothing the header spec does not
/**
 * Twelve screenshots of the rebuilt project Home (PAN-6898 WI-9c): three
 * viewports, light and dark, a busy and a quiet project. The frame is pinned so
 * that each pane matches a pane of docs/design/project-home/mockup.html.
 *
 *   npm run build
 *   cd src/dashboard/frontend && HOME_SCREENSHOT_DIR=<repo>/docs/screenshots/pan-6898 \
 *     npx playwright test tests/pan-6898-project-home-screenshots.spec.ts
 */
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { HOME, openSeededHome, type HomeSeed } from './fixtures/project-home.js';

test.setTimeout(120_000);
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const FRAMES: ReadonlyArray<{ viewport: number; pane: number } & Pick<HomeSeed, 'leftColumn' | 'activityFeed'>> = [
  { viewport: 900, leftColumn: 'collapsed', activityFeed: 'closed', pane: 852 },
  { viewport: 1280, leftColumn: 'open', activityFeed: 'open', pane: 696 },
  { viewport: 1700, leftColumn: 'open', activityFeed: 'open', pane: 1116 },
];

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const project of ['busy', 'quiet'] as const) {
  for (const { viewport, pane, ...frame } of FRAMES) {
    for (const theme of ['light', 'dark'] as const) {
      const file = `${project}-${viewport}-${theme}.png`;
      test(file, async ({ page }) => {
        await page.setViewportSize({ width: viewport, height: 1000 });
        await openSeededHome(page, dashboard.baseUrl, { theme, project, ...frame });
        await expect.poll(() => page.locator(HOME).evaluate((el) => el.getBoundingClientRect().width)).toBe(pane);
        const dir = process.env.HOME_SCREENSHOT_DIR;
        await page.screenshot({ path: dir ? path.join(dir, file) : test.info().outputPath(file) });
      });
    }
  }
}
