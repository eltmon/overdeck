/**
 * PAN-7060: proves tests/fixtures/page-sweep.ts's pageProblems and sweepPage against synthetic
 * content, with page.setContent and no dashboard.
 */
import { expect, test } from '@playwright/test';
import { PAGE_WIDTHS, SWEEP_VIEWPORT, pageProblems, sweepPage } from './fixtures/page-sweep.js';

// Headless Chromium hides scrollbars, which would shift every measurement.
test.use({ viewport: SWEEP_VIEWPORT, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const RESET = '<style>* { margin: 0; padding: 0; box-sizing: border-box; }</style>';

test('reports a sideways-scroll problem for an overflow:auto box and a clip problem for an overflow:hidden box', async ({ page }) => {
  await page.setContent(`${RESET}
    <main style="width: 480px;">
      <div style="overflow: auto; width: 100%; height: 20px;"><div style="width: 600px; height: 10px;"></div></div>
      <div style="overflow: hidden; width: 100%; height: 20px;"><div style="width: 600px; height: 10px;"></div></div>
    </main>
  `);
  const problems = await page.evaluate(pageProblems);
  expect(problems).toContainEqual(expect.stringContaining('scrolls sideways by'));
  expect(problems).toContainEqual(expect.stringContaining('clips by'));
});

test('reports a squeezed-text problem for a 10 px ellipsis span', async ({ page }) => {
  await page.setContent(`${RESET}
    <main style="width: 480px;">
      <span style="display: inline-block; width: 10px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;">a long label</span>
    </main>
  `);
  const problems = await page.evaluate(pageProblems);
  expect(problems).toContainEqual(expect.stringContaining('text squeezed to'));
});

test('reports no problem for a short, whole word in an ellipsis element narrower than 24 px', async ({ page }) => {
  await page.setContent(`${RESET}
    <main style="width: 480px;">
      <span data-testid="short-word" style="display: inline-block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font: 10px sans-serif;">Diff</span>
    </main>
  `);
  expect(await page.getByTestId('short-word').evaluate((el) => el.clientWidth)).toBeLessThan(24);
  expect(await page.evaluate(pageProblems)).toEqual([]);
});

test('reports a problem that contains the button\'s name for a button 20 px past the right edge of main', async ({ page }) => {
  await page.setContent(`${RESET}
    <main style="width: 300px; position: relative; height: 40px;">
      <button data-testid="overflowing-button" style="position: absolute; left: 270px; width: 50px;">Go</button>
    </main>
  `);
  const problems = await page.evaluate(pageProblems);
  expect(problems).toContainEqual(expect.stringContaining('"overflowing-button" ends outside the page'));
});

test('a page whose content fits returns an empty list at every width in PAGE_WIDTHS', async ({ page }) => {
  await page.setContent(`${RESET}
    <main style="display: flex; width: 1656px;">
      <div style="padding: 8px;">fits fine</div>
    </main>
  `);
  expect(await sweepPage(page, PAGE_WIDTHS)).toEqual([]);
});
