/**
 * PAN-6668 WI-8: @overdeck/timelapse mount() in headless Chromium (WebGL2 via
 * SwiftShader): seek determinism and growth, play to the end, destroy,
 * reduced motion, the no-WebGL2 message, and invalid data.
 *
 * PAN-6688 WI-7: bloom, quad edges and labels after a seek; the caption
 * stack while playing; no glow but bloom under reduced motion.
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

/**
 * Init script replacing requestAnimationFrame/cancelAnimationFrame with a
 * queue the test drives at exact timestamps via window.__runRaf(ts), so a
 * frame's wall-clock interval is deterministic without a real wait.
 */
function stubRaf(): void {
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = ++nextId;
    queue.set(id, cb);
    return id;
  };
  window.cancelAnimationFrame = (id: number): void => {
    queue.delete(id);
  };
  (window as unknown as Record<string, unknown>).__runRaf = (ts: number): void => {
    const callbacks = [...queue.values()];
    queue.clear();
    for (const cb of callbacks) cb(ts);
  };
}

/** Runs the queued rAF callbacks at the given timestamp (page context; requires stubRaf as the init script). */
function runRaf(page: Page, ts: number): Promise<void> {
  return page.evaluate((t) => (window as any).__runRaf(t), ts);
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
    expect(await page.evaluate(() => (window as any).controller.getStats().playing)).toBe(false);
    await expect(page.locator('button.tl-play').getAttribute('aria-label')).resolves.toBe('Play');
    await page.evaluate(() => (window as any).controller.play());
    expect(await page.evaluate(() => (window as any).controller.getStats().playing)).toBe(false);
    await expect(page.locator('button.tl-play').getAttribute('aria-label')).resolves.toBe('Play');
    await page.context().close();
  });

  it('stays paused while the WebGL context is lost and plays after restore (PAN-6686 play-needs-renderer)', async () => {
    const page = await open();
    await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      const canvas = document.querySelector('canvas.tl-canvas') as HTMLCanvasElement;
      const gl = canvas.getContext('webgl2') as WebGL2RenderingContext;
      w.loseContextExt = gl.getExtension('WEBGL_lose_context');
      w.loseContextExt.loseContext();
    });
    await page.waitForFunction(() => !document.querySelector('.tl-message')?.hasAttribute('hidden'));
    await page.evaluate(() => (window as any).controller.play());
    expect(await page.evaluate(() => (window as any).controller.getStats().playing)).toBe(false);
    await page.evaluate(() => (window as any).loseContextExt.restoreContext());
    await page.waitForFunction(() => document.querySelector('.tl-message')?.hasAttribute('hidden'));
    await page.evaluate(() => (window as any).controller.play());
    expect(await page.evaluate(() => (window as any).controller.getStats().playing)).toBe(true);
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

  it('draws bloom, quad edges and labels after a seek', async () => {
    const page = await open();
    const result = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      const first = w.fixture.events[0].t;
      controller.seek(first + (controller.getStats().endT - first) * 0.6);
      return { counts: w.__tlDebug.frameCounts(), labels: w.__tlDebug.labels() as string[] };
    });
    expect(result.counts.bloom).toBeGreaterThan(0);
    expect(result.counts.dirs).toBeGreaterThan(1);
    expect(result.counts.edgeVertices).toBe(6 * (result.counts.dirs - 1));
    expect(result.labels.length).toBeGreaterThan(0);
    await page.context().close();
  });

  it('stacks milestone captions while playing and clears them on seek', async () => {
    const page = await open();
    const first = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      const milestone = Math.min(...(w.fixture.milestones as Array<{ t: number }>).map((m) => m.t));
      w.controller.seek(milestone - 86_400);
      w.controller.play();
      return milestone;
    });
    await page.waitForFunction(() => (window as any).__tlDebug.captions().length >= 1, undefined, { timeout: 30_000 });
    expect(await page.locator('.tl-caption-line').count()).toBeGreaterThanOrEqual(1);
    const cleared = await page.evaluate((t) => {
      const w = window as unknown as Record<string, any>;
      w.controller.pause();
      w.controller.seek(t);
      return w.__tlDebug.captions().length;
    }, first);
    expect(cleared).toBe(0);
    expect(await page.locator('.tl-caption-line').count()).toBe(0);
    await page.context().close();
  });

  it('draws no glow but keeps bloom under reduced motion', async () => {
    const page = await open({ reducedMotion: 'reduce' });
    const counts = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      const first = w.fixture.events[0].t;
      controller.seek(first + (controller.getStats().endT - first) * 0.6);
      return w.__tlDebug.frameCounts();
    });
    expect(counts.glow).toBe(0);
    expect(counts.bloom).toBeGreaterThan(0);
    await page.context().close();
  });

  it('draws glow after a seek without reduced motion', async () => {
    const page = await open();
    const counts = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      controller.seek(controller.getStats().endT);
      return w.__tlDebug.frameCounts();
    });
    expect(counts.glow).toBeGreaterThan(0);
    await page.context().close();
  });

  it('counts a long frame at its wall-clock length in getStats (PAN-6686 wall-clock-stats)', async () => {
    const page = await open({}, stubRaf);
    await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      w.controller.play();
    });
    for (const ts of [1000, 1016, 2016, 2032]) await runRaf(page, ts);
    const stats = await page.evaluate(() => (window as any).controller.getStats());
    expect(stats.elapsedMs).toBeGreaterThanOrEqual(1000);
    expect(stats.p95FrameMs).toBe(1000);
    await page.context().close();
  });

  it('does not resume on append after a seek to the end while playing (PAN-6686 seek-end-stop)', async () => {
    const page = await open({}, stubRaf);
    const result = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      const endT = controller.getStats().endT;
      controller.play();
      controller.seek(endT);
      const stoppedBySeek = controller.getStats().playing;
      controller.appendEvents([{ t: endT + 86_400, path: 'zz/new.ts', action: 'A' }]);
      const afterAppendAfterSeekStop = controller.getStats().playing;
      return { stoppedBySeek, afterAppendAfterSeekStop };
    });
    expect(result.stoppedBySeek).toBe(false);
    expect(result.afterAppendAfterSeekStop).toBe(false);
    await page.context().close();
  });

  it('resumes on append after playback runs into the end on its own (PAN-6686 seek-end-stop control)', async () => {
    const page = await open({}, stubRaf);
    await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      w.controller = controller;
      controller.seek(controller.getStats().endT - 1);
      controller.play();
    });
    let ts = 1000;
    await runRaf(page, ts);
    for (let i = 0; i < 50 && (await page.evaluate(() => (window as any).controller.getStats().playing)); i++) {
      ts += 16;
      await runRaf(page, ts);
    }
    expect(await page.evaluate(() => (window as any).controller.getStats().playing)).toBe(false);
    const endT = await page.evaluate(() => (window as any).controller.getStats().endT);
    await page.evaluate(
      (t) => (window as any).controller.appendEvents([{ t: t + 86_400, path: 'zz/new.ts', action: 'A' }]),
      endT,
    );
    expect(await page.evaluate(() => (window as any).controller.getStats().playing)).toBe(true);
    await page.context().close();
  });

  it('clears focus when appendEvents removes the focused directory and keeps it otherwise (PAN-6686 append-focus)', async () => {
    const page = await open();
    const result = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
      const endT = controller.getStats().endT;
      controller.seek(endT);

      const alive = new Set<string>();
      for (const e of w.fixture.events as Array<{ t: number; path: string; action: string }>) {
        if (e.t > endT) break;
        if (e.action === 'A') alive.add(e.path);
        else if (e.action === 'D') alive.delete(e.path);
      }
      const workflowFiles = [...alive].filter((p) => p.startsWith('.github/workflows/'));

      controller.focus('.github/workflows');
      const focusedBefore = document.querySelector('.tl-player')?.getAttribute('data-camera-mode');
      controller.appendEvents(workflowFiles.map((path) => ({ t: endT, path, action: 'D' })));
      const modeAfterDeletingFocusedDir = document.querySelector('.tl-player')?.getAttribute('data-camera-mode');
      controller.focus('.github/workflows');
      const modeAfterRefocusAttempt = document.querySelector('.tl-player')?.getAttribute('data-camera-mode');

      // Second case: focusing src and deleting a file outside it leaves focus mode alone.
      controller.focus('src');
      const srcFocusedBefore = document.querySelector('.tl-player')?.getAttribute('data-camera-mode');
      const outsideSrc = [...alive].find((p) => !p.startsWith('src/') && !workflowFiles.includes(p));
      if (outsideSrc) controller.appendEvents([{ t: endT, path: outsideSrc, action: 'D' }]);
      const modeAfterUnrelatedDelete = document.querySelector('.tl-player')?.getAttribute('data-camera-mode');

      return { workflowFiles, focusedBefore, modeAfterDeletingFocusedDir, modeAfterRefocusAttempt, srcFocusedBefore, modeAfterUnrelatedDelete, outsideSrc };
    });
    expect(result.workflowFiles.length).toBeGreaterThan(0);
    expect(result.focusedBefore).toBe('focus');
    expect(result.modeAfterDeletingFocusedDir).toBe('auto');
    expect(result.modeAfterRefocusAttempt).toBe('auto');
    expect(result.srcFocusedBefore).toBe('focus');
    expect(result.outsideSrc).toBeTruthy();
    expect(result.modeAfterUnrelatedDelete).toBe('focus');
    await page.context().close();
  });
});
