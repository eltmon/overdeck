/**
 * PAN-6668 WI-11: milestone ticks on the timelapse rail in headless Chromium:
 * labels, the hover tooltip, and click-to-seek with onSeek.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/timelapse-rail.slow.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { CHROMIUM_ARGS, serveHarness, type Harness } from '../fixtures/timelapse-harness.js';

let browser: Browser;
let harness: Harness;
let page: Page;

beforeAll(async () => {
  harness = await serveHarness();
  browser = await chromium.launch({ args: CHROMIUM_ARGS });
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(harness.url);
  await page.evaluate(() => {
    const w = window as unknown as Record<string, any>;
    w.seeks = [];
    w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, {
      autoplay: false,
      debug: true,
      onSeek: (t: number) => w.seeks.push(t),
    });
  });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await harness?.close();
});

describe('timelapse milestone rail (PAN-6668 WI-11)', { timeout: 60_000 }, () => {
  it('renders one labelled tick per milestone, in time order along the rail', async () => {
    const ticks = await page.evaluate(() =>
      [...document.querySelectorAll('button.tl-tick')].map((b) => ({ label: b.getAttribute('aria-label'), x: b.getBoundingClientRect().x })),
    );
    expect(ticks.map((t) => t.label)).toEqual([
      'Jump to Alpha, January 15, 2026',
      'Jump to Beta, February 4, 2026',
      'Jump to Gamma, February 24, 2026',
    ]);
    expect(ticks[0].x).toBeLessThan(ticks[1].x);
    expect(ticks[1].x).toBeLessThan(ticks[2].x);
  });

  it('shows a tooltip with the label and UTC date on hover', async () => {
    await page.locator('button.tl-tick').nth(1).hover();
    const tooltip = page.locator('.tl-rail-tooltip');
    await expect(tooltip.isVisible()).resolves.toBe(true);
    const text = await tooltip.textContent();
    expect(text).toContain('Beta');
    expect(text).toContain('February 4, 2026');
  });

  it('seeks to the milestone on click and reports it to onSeek', async () => {
    await page.locator('button.tl-tick').nth(1).click();
    const result = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      return { t: w.controller.getStats().t, milestone: w.fixture.milestones[1].t, seeks: w.seeks };
    });
    expect(result.t).toBe(result.milestone);
    expect(result.seeks).toEqual([result.milestone]);
  });
});
