/**
 * PAN-6668 WI-12: host overlays in headless Chromium: a markers track click,
 * the color-by legend, and appendEvents resuming playback at the live edge
 * (D24). This is the surface PAN-6669 builds on, tested without the report.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/timelapse-overlays.slow.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { CHROMIUM_ARGS, FIXTURE_MODELS, serveHarness, type Harness } from '../fixtures/timelapse-harness.js';

let browser: Browser;
let harness: Harness;

beforeAll(async () => {
  harness = await serveHarness();
  browser = await chromium.launch({ args: CHROMIUM_ARGS });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await harness?.close();
});

async function mounted(extra: Record<string, unknown> = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(harness.url);
  await page.evaluate((options) => {
    const w = window as unknown as Record<string, any>;
    w.trackClicks = [];
    w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, {
      autoplay: false,
      debug: true,
      onTrackClick: (point: unknown, track: { id: string }) => w.trackClicks.push({ point, trackId: track.id }),
      ...options,
    });
  }, extra);
  return page;
}

describe('timelapse host overlays (PAN-6668 WI-12)', { timeout: 60_000 }, () => {
  it('calls onTrackClick with the clicked markers point and its track', async () => {
    const page = await mounted();
    const box = await page.locator('canvas.tl-strip').boundingBox();
    if (!box) throw new Error('no track strip');
    const target = await page.evaluate((width) => {
      const w = window as unknown as Record<string, any>;
      const first = w.fixture.events[0].t;
      const end = w.controller.getStats().endT;
      const point = w.fixture.tracks[0].points[1];
      return { x: 6 + (width - 12) * ((point.t - first) / (end - first)), point };
    }, box.width);
    await page.mouse.click(box.x + target.x + 2, box.y + box.height / 2);
    const clicks = await page.evaluate(() => (window as any).trackClicks);
    expect(clicks).toEqual([{ point: target.point, trackId: 'releases' }]);
    await page.mouse.move(box.x + target.x, box.y + box.height / 2);
    await expect(page.locator('.tl-strip-tooltip').textContent()).resolves.toContain('v0.2');
    await page.close();
  });

  it('shows the model legend for setColorBy("model") and hides it for extension', async () => {
    const page = await mounted();
    await page.evaluate(() => (window as any).controller.seek((window as any).controller.getStats().endT));
    const legend = page.locator('ul.tl-legend');
    expect(await legend.isVisible()).toBe(false);
    await page.evaluate(() => (window as any).controller.setColorBy('model'));
    expect(await legend.isVisible()).toBe(true);
    const labels = await legend.locator('li').allTextContents();
    expect([...labels].sort()).toEqual([...FIXTURE_MODELS].sort());
    await page.evaluate(() => (window as any).controller.setColorBy('extension'));
    expect(await legend.isVisible()).toBe(false);
    await page.close();
  });

  it('resumes playback when appendEvents extends history after the player ended', async () => {
    const page = await mounted({ secondsPerDay: 0.02 });
    await page.evaluate(() => (window as any).controller.play());
    await page.waitForFunction(() => !(window as any).controller.getStats().playing, undefined, { timeout: 30_000 });
    // Append and read the stats in one task: at this playback rate the new events
    // play out in a fraction of a second, so a later read could see the player ended again.
    const { oldEnd, after } = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const end = w.controller.getStats().endT;
      const events = Array.from({ length: 10 }, (_, i) => ({ t: end + (i + 1) * 86_400, path: `live/new-${i}.ts`, action: 'A', commit: `live${i}` }));
      w.controller.appendEvents(events);
      return { oldEnd: end, after: w.controller.getStats() };
    });
    expect(after.endT).toBeGreaterThan(oldEnd);
    expect(after.playing).toBe(true);
    await page.waitForFunction((end) => (window as any).controller.getStats().t > end, oldEnd);
    await page.close();
  });

  // PAN-6669 D14: a live commit carries its attribute values, so it colors by them.
  it('colors appended events by the attribute values passed with them', async () => {
    const page = await mounted({ colorBy: 'agent' });
    const labels = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const end = w.controller.getStats().endT;
      w.controller.appendEvents([{ t: end + 86_400, path: 'live/new.ts', action: 'A', commit: 'c2' }], { c2: { agent: 'beta' } });
      w.controller.seek(w.controller.getStats().endT);
      return w.controller.getLegend().map((entry: { label: string }) => entry.label);
    });
    expect(labels).toContain('beta');
    await page.close();
  });

  it('rejects a non-string attribute value with TimelapseDataError', async () => {
    const page = await mounted();
    const error = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const end = w.controller.getStats().endT;
      try {
        w.controller.appendEvents([{ t: end + 86_400, path: 'live/bad.ts', action: 'A', commit: 'c3' }], { c3: { agent: 7 } });
        return null;
      } catch (caught) {
        return { name: (caught as Error).name, isDataError: caught instanceof w.OverdeckTimelapse.TimelapseDataError };
      }
    });
    expect(error).toEqual({ name: 'TimelapseDataError', isDataError: true });
    await page.close();
  });

  it('reaches track points from the keyboard and activates onTrackClick (PAN-6686 track-keyboard)', async () => {
    const page = await mounted();
    const toolbar = page.locator('[role="toolbar"][aria-label="Track points"]');
    const buttons = toolbar.locator('button.tl-track-point');
    const firstSortedPoint = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const entries = (w.fixture.tracks as Array<{ id: string; points: Array<{ t: number; label?: string }> }>).flatMap((track) =>
        track.points.map((point) => ({ point, trackId: track.id })),
      );
      entries.sort((a, b) => a.point.t - b.point.t);
      return entries[0];
    });

    await buttons.first().focus();
    const tabIndexes = await buttons.evaluateAll((els) => els.map((el) => (el as HTMLButtonElement).tabIndex));
    expect(tabIndexes.filter((t) => t === 0)).toHaveLength(1);
    expect(tabIndexes[0]).toBe(0);
    for (const label of await buttons.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))) {
      expect(label).toBeTruthy();
    }

    await page.keyboard.press('ArrowRight');
    const activeAfterRight = await page.evaluate(() => (document.activeElement as HTMLButtonElement | null)?.tabIndex);
    expect(activeAfterRight).toBe(0);
    const secondButtonFocused = await page.evaluate(
      () => document.activeElement === document.querySelectorAll('[role="toolbar"][aria-label="Track points"] button.tl-track-point')[1],
    );
    expect(secondButtonFocused).toBe(true);

    const tBeforeEnd = await page.evaluate(() => (window as any).controller.getStats().t);
    await page.keyboard.press('End');
    const lastButtonFocused = await page.evaluate(() => {
      const list = document.querySelectorAll('[role="toolbar"][aria-label="Track points"] button.tl-track-point');
      return document.activeElement === list[list.length - 1];
    });
    expect(lastButtonFocused).toBe(true);
    expect(await page.evaluate(() => (window as any).controller.getStats().t)).toBe(tBeforeEnd);

    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    const clicks = await page.evaluate(() => (window as any).trackClicks);
    expect(clicks).toEqual([{ point: firstSortedPoint.point, trackId: firstSortedPoint.trackId }]);
    await page.close();
  });
});
