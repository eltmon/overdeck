/**
 * PAN-6668 WI-8: @overdeck/timelapse mount() in headless Chromium (WebGL2 via
 * SwiftShader): seek determinism and growth, play to the end, destroy,
 * reduced motion, the no-WebGL2 message, and invalid data.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/timelapse-mount.slow.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { CHROMIUM_ARGS, serveHarness, type Harness } from '../fixtures/timelapse-harness.js';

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

async function open(contextOptions: BrowserContextOptions = {}, initScript?: () => void): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...contextOptions });
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  await page.goto(harness.url);
  return page;
}

/** Waits for `count` animation frames inside the page. */
async function frames(page: Page, count: number): Promise<void> {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }, count);
}

describe('timelapse mount (PAN-6668 WI-8)', { timeout: 60_000 }, () => {
  it('draws more at 100% than at 25%, and seek(t) draws the same frame whatever came before', async () => {
    const page = await open();
    const result = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      const first = w.fixture.events[0].t;
      const end = controller.getStats().endT;
      const at = (f: number) => first + (end - first) * f;
      const read = (f: number) => {
        controller.seek(at(f));
        return w.__tlDebug.drawAndRead() as { nonBackgroundPixels: number; hash: string };
      };
      const p25 = read(0.25);
      const p60 = read(0.6);
      const p100 = read(1);
      const again60 = read(0.6);
      read(0.1);
      const back60 = read(0.6);
      return { p25, p60, p100, again60, back60 };
    });
    expect(result.p100.nonBackgroundPixels).toBeGreaterThan(result.p25.nonBackgroundPixels);
    expect(result.p25.nonBackgroundPixels).toBeGreaterThan(0);
    expect(result.again60.hash).toBe(result.p60.hash);
    expect(result.back60.hash).toBe(result.p60.hash);
    await page.context().close();
  });

  it('plays forward, stops at endT, and destroy() empties the host', async () => {
    const page = await open();
    const start = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true, secondsPerDay: 0.02 });
      w.controller.play();
      return w.controller.getStats();
    });
    expect(start.playing).toBe(true);
    await page.waitForFunction(() => (window as any).controller.getStats().t > (window as any).fixture.events[0].t);
    await page.waitForFunction(() => !(window as any).controller.getStats().playing, undefined, { timeout: 30_000 });
    const end = await page.evaluate(() => (window as any).controller.getStats());
    expect(end.playing).toBe(false);
    expect(end.t).toBe(end.endT);
    expect(end.frames).toBeGreaterThan(0);
    const label = await page.locator('.tl-month').textContent();
    expect(label).toBe('March 2026');
    const children = await page.evaluate(() => {
      (window as any).controller.destroy();
      return document.getElementById('app')?.childNodes.length;
    });
    expect(children).toBe(0);
    await page.context().close();
  });

  it('starts paused under prefers-reduced-motion', async () => {
    const page = await open({ reducedMotion: 'reduce' });
    const stats = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      return w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { debug: true }).getStats();
    });
    expect(stats.playing).toBe(false);
    await page.context().close();
  });

  it('shows the no-WebGL2 message and draws no frames when WebGL2 is missing', async () => {
    const page = await open({}, () => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
        if (type === 'webgl2') return null;
        return (original as (...args: unknown[]) => unknown).call(this, type, ...rest);
      } as typeof original;
    });
    await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: true, messages: { noWebGL: 'No WebGL2 here.' } });
      w.controller.play();
    });
    await frames(page, 5);
    await expect(page.locator('.tl-message').textContent()).resolves.toBe('No WebGL2 here.');
    expect(await page.locator('.tl-message').isVisible()).toBe(true);
    expect(await page.evaluate(() => (window as any).controller.getStats().frames)).toBe(0);
    await page.context().close();
  });

  it('throws TimelapseDataError for an unsorted event list', async () => {
    const page = await open();
    const error = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const events = [...w.fixture.events];
      [events[3], events[200]] = [events[200], events[3]];
      try {
        w.OverdeckTimelapse.mount(document.getElementById('app'), { ...w.fixture, events });
        return null;
      } catch (e) {
        return { name: (e as Error).name, isClass: e instanceof w.OverdeckTimelapse.TimelapseDataError, paths: (e as { errors: Array<{ path: string }> }).errors.map((x) => x.path) };
      }
    });
    expect(error?.name).toBe('TimelapseDataError');
    expect(error?.isClass).toBe(true);
    expect(error?.paths.length).toBeGreaterThan(0);
    expect(error?.paths.every((path) => path.startsWith('events'))).toBe(true);
    expect(await page.evaluate(() => document.getElementById('app')?.childNodes.length)).toBe(0);
    await page.context().close();
  });
});
