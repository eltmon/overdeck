// playwright-ci: exclude takes pictures for the pull request
/**
 * PAN-7817: the office files in pictures, in light, dark and phone width. `npm run build` first.
 *
 *   PICTURES=before npx playwright test tests/pan-7817-office-pictures.spec.ts
 *
 * The pictures go to docs/screenshots/pan-7817/<file>-<light|dark|phone>-<before|after>.png.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openOfficeFile, startOfficeDashboard, type OfficeFile } from './fixtures/office-files.js';

const FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-7817');
const STAGE = process.env.PICTURES === 'before' ? 'before' : 'after';
const FILES: readonly OfficeFile[] = [
  'word-text.docx',
  'word-asian.docx',
  'word-scripts.docx',
  'word-columns.docx',
  'sheet-styles.xlsx',
  'sheet-chart.xlsx',
  'deck.pptx',
];
const LOOKS = [
  { look: 'light', theme: 'light', viewport: { width: 1280, height: 720 } },
  { look: 'dark', theme: 'dark', viewport: { width: 1280, height: 720 } },
  { look: 'phone', theme: 'light', viewport: { width: 390, height: 844 } },
] as const;

test.setTimeout(120_000);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => {
  dashboard = await startOfficeDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
});

for (const { look, theme, viewport } of LOOKS)
  for (const name of FILES)
    test(`${name} in ${look}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport, colorScheme: theme });
      const page = await context.newPage();
      await page.addInitScript((value) => {
        localStorage.setItem('overdeck.ui.appearance', value);
        localStorage.setItem('overdeck.ui.theme', value);
      }, theme);
      await openOfficeFile(page, dashboard, name);
      const pane = page.getByTestId('code-pane-viewer');
      const shown = name.endsWith('.xlsx') ? pane.locator('canvas').first() : pane.getByRole('group').first();
      await expect(shown).toBeVisible({ timeout: 30_000 });
      // The canvas is painted after the page has its size; a still picture is a finished one.
      let last = '';
      await expect
        .poll(
          async () => {
            const shot = (await page.screenshot({ animations: 'disabled' })).toString('base64');
            const still = shot === last;
            last = shot;
            return still;
          },
          { intervals: [1500], timeout: 30_000 },
        )
        .toBe(true);
      await page.screenshot({
        path: path.join(FOLDER, `${name.replace(/\.\w+$/, '')}-${look}-${STAGE}.png`),
        animations: 'disabled',
      });
      await context.close();
    });
