// playwright-ci: exclude local screenshots of Blueprint beside the PAN-7134 mockup
/**
 * PAN-7134 WI-16: Blueprint and the mockup side by side, for docs/design/pan-7134/comparison.md.
 * One picture per screen, mode and size: the dashboard on the left, the mockup on the right.
 * `npm run build` first.
 *
 *   PAN_7134_COMPARE=<dir> npx playwright test tests/profiling/pan-7134-compare-shots.spec.ts
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { setLook, startLookDashboard, THEME_PAGES, withLookPage } from '../fixtures/theme-pages.js';

const OUT = process.env.PAN_7134_COMPARE ?? '';
const MOCKUP = new URL('../../../../../docs/design/mockups/xbrief-theme/index.html', import.meta.url);
const SIZES = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

/** A screen: the theme page that shows it, what to open there, and the mockup's name for it. */
const SCREENS: ReadonlyArray<{ name: string; page: string; phonePage?: string; mockup: string; view?: string; prepare?: (page: Page) => Promise<void> }> = [
  { name: 'home', page: 'project-home', phonePage: 'narrow', mockup: 'home' },
  { name: 'conversation', page: 'conversation', mockup: 'conv' },
  { name: 'issue', page: 'issue-tab', mockup: 'issue' },
  { name: 'settings', page: 'settings', mockup: 'settings' },
  { name: 'dialog', page: 'project-home', phonePage: 'narrow', mockup: 'dialog', prepare: async (page) => {
    await page.getByRole('button', { name: 'Start an issue…' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  } },
  { name: 'menu', page: 'project-home', phonePage: 'narrow', mockup: 'menu', prepare: async (page) => {
    await page.locator('[data-testid="agents-menu-trigger"]').click();
    await expect(page.locator('[data-testid="agents-menu"]')).toBeVisible();
  } },
  { name: 'terminal', page: 'conversation', mockup: 'conv', view: 'term', prepare: async (page) => {
    await page.getByRole('button', { name: 'Terminal', exact: true }).or(page.getByRole('tab', { name: 'Terminal', exact: true })).first().click();
    await expect(page.locator('.xterm-host').first()).toBeVisible();
  } },
];

if (OUT) {
  for (const screen of SCREENS) {
    test(`captures ${screen.name} beside the mockup`, async ({ browser }) => {
      test.setTimeout(240_000);
      mkdirSync(OUT, { recursive: true });
      const dashboard = await startLookDashboard('blueprint');
      const context = await browser.newContext({ reducedMotion: 'reduce' });
      try {
        const mockup = await context.newPage();
        await mockup.goto(fileURLToPath(MOCKUP).replace(/^/, 'file://'));
        const board = await context.newPage();
        for (const size of SIZES) {
          for (const mode of ['light', 'dark'] as const) {
            const themePage = THEME_PAGES.find(({ id }) => id === (size.width < 500 ? screen.phonePage ?? screen.page : screen.page))!;
            let ours = Buffer.alloc(0);
            await withLookPage(browser, dashboard.baseUrl, themePage, mode, async (page) => {
              await setLook(page, 'blueprint', mode === 'dark');
              // Opened wide first: the left column and the Settings sections are hidden on a phone,
              // where the activity feed would cover the page.
              const feed = page.locator('[data-testid="topbar-activity-feed"][aria-pressed="true"]');
              if (size.width < 500 && await feed.isVisible()) await feed.click();
              await page.setViewportSize(size);
              await screen.prepare?.(page);
              ours = await page.screenshot();
            });
            await mockup.setViewportSize(size);
            // The mockup keeps its state in top-level script variables.
            await mockup.evaluate(`S.look = 'xbrief'; S.dark = ${mode === 'dark'}; S.view = '${screen.view ?? 'chat'}'; go('${screen.mockup}'); document.getElementById('mock').style.display = 'none'`);
            const theirs = await mockup.screenshot();
            await board.setViewportSize({ width: size.width * 2 + 24, height: size.height });
            await board.setContent(`<body style="margin:0;display:flex;gap:24px;background:#888">${[ours, theirs].map((png) => `<img src="data:image/png;base64,${png.toString('base64')}">`).join('')}`);
            await board.screenshot({ path: join(OUT, `${screen.name}-${size.width}-${mode}.png`) });
          }
        }
      } finally {
        await context.close();
        await dashboard.stop();
      }
    });
  }
}
