/**
 * PAN-6708 WI-1: controller.startCapture() in headless Chromium (WebGL2 via
 * SwiftShader). The compositor is even-sized and at most maxWidth wide, its
 * stream has one video track, it holds the drawn scene after playback frames,
 * getStats() reports startT and speed, and stop() ends the track.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/timelapse-capture.slow.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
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

describe('timelapse startCapture (PAN-6708 WI-1)', { timeout: 60_000 }, () => {
  it('records an even-sized compositor that holds the drawn scene, then stops its track', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(harness.url);
    const result = await page.evaluate(async () => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, colorBy: 'model' });
      const capture = controller.startCapture({ maxWidth: 640 });
      const tracks = capture.stream.getVideoTracks();
      controller.play();
      for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const g = capture.canvas.getContext('2d') as CanvasRenderingContext2D;
      const cx = Math.floor(capture.width / 2) - 25;
      const cy = Math.floor(capture.height / 2) - 25;
      const pixels = g.getImageData(cx, cy, 50, 50).data;
      // DEFAULT_THEME.background, #0a0a0f.
      const background = [10, 10, 15];
      let differing = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] !== background[0] || pixels[i + 1] !== background[1] || pixels[i + 2] !== background[2]) differing += 1;
      }
      const stats = controller.getStats();
      capture.stop();
      capture.stop();
      return {
        trackCount: tracks.length,
        width: capture.width,
        height: capture.height,
        differing,
        startT: stats.startT,
        t: stats.t,
        speed: stats.speed,
        readyState: tracks[0]?.readyState,
      };
    });
    expect(result.trackCount).toBe(1);
    expect(result.width).toBeLessThanOrEqual(640);
    expect(result.width % 2).toBe(0);
    expect(result.height % 2).toBe(0);
    expect(result.differing).toBeGreaterThan(0);
    expect(typeof result.startT).toBe('number');
    expect(result.startT).toBeLessThanOrEqual(result.t);
    expect(result.speed).toBe(1);
    expect(result.readyState).toBe('ended');
    await context.close();
  });

  it('throws without WebGL2', async () => {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    await context.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
        if (type === 'webgl2') return null;
        return (original as (...args: unknown[]) => unknown).call(this, type, ...rest);
      } as typeof HTMLCanvasElement.prototype.getContext;
    });
    const page = await context.newPage();
    await page.goto(harness.url);
    const message = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false });
      try {
        controller.startCapture();
        return 'no error';
      } catch (error) {
        return (error as Error).message;
      }
    });
    expect(message).toBe('Recording needs WebGL2');
    await context.close();
  });

  it('leaves no listener behind when the stream cannot start, and reports playback cheaply (PAN-6708 review)', async () => {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await context.newPage();
    await page.goto(harness.url);
    const result = await page.evaluate(async () => {
      const w = window as unknown as Record<string, any>;
      const controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false });
      let error = '';
      try {
        controller.startCapture({ fps: -1 });
      } catch (e) {
        error = (e as Error).name;
      }
      const capture = controller.startCapture({ maxWidth: 320 });
      controller.play();
      for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const playback = controller.getPlayback();
      const stats = controller.getStats();
      capture.stop();
      return { error, playback, stats };
    });
    expect(result.error).not.toBe('');
    expect(Object.keys(result.playback).sort()).toEqual(['endT', 'playing', 'speed', 'startT', 't']);
    expect(result.playback.endT).toBe(result.stats.endT);
    expect(result.playback.startT).toBe(result.stats.startT);
    await context.close();
  });
});
