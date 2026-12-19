/**
 * PAN-6668 WI-10: timelapse gestures in headless Chromium at 100% of the
 * fixture: wheel zoom, drag pan, directory and file selection (D14), and a
 * two-finger touch pinch through CDP.
 *
 * PAN-6688 WI-1: the wheel policy (D27), engagement (D28), the zoom hint
 * (D29) and one-finger touch on an unengaged player (D30).
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/timelapse-gestures.slow.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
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

/** Mounts at 100% with callbacks that record into window.selections; `directoryResult` is what onSelectDirectory returns. */
async function mounted(directoryResult?: boolean, hasTouch = false, wheelZoom?: 'modifier' | 'always'): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, hasTouch });
  await page.goto(harness.url);
  await page.evaluate(([result, zoom]) => {
    const w = window as unknown as Record<string, any>;
    w.selections = [];
    w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, {
      autoplay: false,
      debug: true,
      ...(zoom ? { wheelZoom: zoom } : {}),
      onSelectDirectory: (path: string) => {
        w.selections.push({ kind: 'directory', path });
        return result;
      },
      onSelectFile: (path: string, info: unknown) => w.selections.push({ kind: 'file', path, info }),
    });
    w.controller.seek(w.controller.getStats().endT);
  }, [directoryResult, wheelZoom] as const);
  return page;
}

async function attribute(page: Page, name: string): Promise<string | null> {
  return page.locator('.tl-player').getAttribute(name);
}

/** A point in page coordinates for a debug screen position (canvas-relative CSS pixels). */
async function pagePoint(page: Page, kind: 'directoryScreenPos' | 'fileScreenPos', path: string): Promise<{ x: number; y: number }> {
  const box = await page.locator('canvas.tl-canvas').boundingBox();
  const pos = await page.evaluate(([k, p]) => (window as any).__tlDebug[k](p), [kind, path] as const);
  if (!box || !pos) throw new Error(`no screen position for ${path}`);
  return { x: box.x + pos.x, y: box.y + pos.y };
}

describe('timelapse gestures (PAN-6668 WI-10)', { timeout: 60_000 }, () => {
  it('zooms with the wheel and pans with a drag', async () => {
    const page = await mounted();
    const scale = await attribute(page, 'data-camera-scale');
    await page.mouse.move(640, 300);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -400);
    await page.keyboard.up('Control');
    await page.waitForFunction((s) => document.querySelector('.tl-player')?.getAttribute('data-camera-scale') !== s, scale);
    const before = await page.evaluate(() => (window as any).__tlDebug.directoryScreenPos('src'));
    await page.mouse.move(600, 300);
    await page.mouse.down();
    await page.mouse.move(700, 360, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('.tl-player')?.getAttribute('data-camera-mode') === 'user');
    const after = await page.evaluate(() => (window as any).__tlDebug.directoryScreenPos('src'));
    expect(after.x - before.x).toBeCloseTo(100, 0);
    expect(after.y - before.y).toBeCloseTo(60, 0);
    expect(await page.evaluate(() => (window as any).selections.length)).toBe(0);
    await page.close();
  });

  it('ignores a plain wheel until the player is engaged, and shows the zoom hint', async () => {
    const page = await mounted();
    const scale = await attribute(page, 'data-camera-scale');
    const box = await page.locator('canvas.tl-canvas').boundingBox();
    if (!box) throw new Error('no canvas box');
    await page.mouse.move(640, 300);
    await page.mouse.wheel(0, -400);
    await page.locator('.tl-hint.tl-show').waitFor({ state: 'visible' });
    expect(await page.locator('.tl-hint').textContent()).toContain('+ scroll to zoom, or click the timelapse first');
    // Give a frame the chance to apply a zoom before checking it did not.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await attribute(page, 'data-camera-scale')).toBe(scale);
    // A click on empty canvas engages the player; a plain wheel then zooms.
    await page.mouse.click(box.x + 5, box.y + 5);
    await page.mouse.move(640, 300);
    await page.mouse.wheel(0, -400);
    await page.waitForFunction((s) => document.querySelector('.tl-player')?.getAttribute('data-camera-scale') !== s, scale);
    // A press outside the player disengages it again.
    await page.evaluate(() => {
      const outside = document.createElement('div');
      outside.id = 'outside';
      outside.style.cssText = 'position:fixed;left:0;top:0;width:20px;height:20px;z-index:10';
      document.body.appendChild(outside);
    });
    await page.mouse.click(10, 10);
    const engagedScale = await attribute(page, 'data-camera-scale');
    await page.mouse.move(640, 300);
    await page.mouse.wheel(0, -400);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await attribute(page, 'data-camera-scale')).toBe(engagedScale);
    await page.close();
  });

  it('zooms on a plain wheel with wheelZoom: always', async () => {
    const page = await mounted(undefined, false, 'always');
    const scale = await attribute(page, 'data-camera-scale');
    await page.mouse.move(640, 300);
    await page.mouse.wheel(0, -400);
    await page.waitForFunction((s) => document.querySelector('.tl-player')?.getAttribute('data-camera-scale') !== s, scale);
    expect(await page.locator('canvas.tl-canvas').evaluate((c) => (c as HTMLCanvasElement).style.touchAction)).toBe('none');
    await page.close();
  });

  it('does not pan or engage on one-finger touch drags before a tap', async () => {
    const page = await mounted(undefined, true);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, x: number, y: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] });
    const canvas = page.locator('canvas.tl-canvas');
    expect(await canvas.evaluate((c) => (c as HTMLCanvasElement).style.touchAction)).toBe('pan-y');
    for (let drag = 0; drag < 2; drag += 1) {
      await touch('touchStart', 520, 360);
      for (let dx = 10; dx <= 120; dx += 10) await touch('touchMove', 520 + dx, 360);
      await touch('touchEnd', 0, 0);
    }
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await attribute(page, 'data-camera-mode')).toBe('auto');
    expect(await canvas.evaluate((c) => (c as HTMLCanvasElement).style.touchAction)).toBe('pan-y');
    expect(await page.evaluate(() => (window as any).selections.length)).toBe(0);
    await page.close();
  });

  it('selects and focuses a clicked directory', async () => {
    const page = await mounted();
    const point = await pagePoint(page, 'directoryScreenPos', 'src/core');
    await page.mouse.click(point.x, point.y);
    expect(await page.evaluate(() => (window as any).selections)).toEqual([{ kind: 'directory', path: 'src/core' }]);
    expect(await attribute(page, 'data-camera-mode')).toBe('focus');
    await page.close();
  });

  it('keeps the camera mode when onSelectDirectory returns false', async () => {
    const page = await mounted(false);
    const point = await pagePoint(page, 'directoryScreenPos', 'docs/guide');
    await page.mouse.click(point.x, point.y);
    expect(await page.evaluate(() => (window as any).selections)).toEqual([{ kind: 'directory', path: 'docs/guide' }]);
    expect(await attribute(page, 'data-camera-mode')).toBe('auto');
    await page.close();
  });

  it('passes a clicked file to onSelectFile with its position and last change', async () => {
    const page = await mounted();
    const path = await page.evaluate(() => {
      const events = (window as any).fixture.events as Array<{ path: string; action: string }>;
      const deleted = new Set(events.filter((e) => e.action === 'D').map((e) => e.path));
      return events.find((e) => e.path.startsWith('tests/unit/') && !deleted.has(e.path))?.path ?? '';
    });
    const point = await pagePoint(page, 'fileScreenPos', path);
    await page.mouse.click(point.x, point.y);
    const selections = await page.evaluate(() => (window as any).selections);
    expect(selections).toHaveLength(1);
    expect(selections[0].kind).toBe('file');
    expect(selections[0].path).toBe(path);
    expect(typeof selections[0].info.x).toBe('number');
    expect(typeof selections[0].info.y).toBe('number');
    expect(selections[0].info.lastTouchedT).toBeGreaterThan(0);
    expect(selections[0].info.lastCommit).toMatch(/^c\d{4}$/);
    expect(await attribute(page, 'data-camera-mode')).toBe('auto');
    await page.close();
  });

  it('zooms with a two-finger touch pinch', async () => {
    const page = await mounted(undefined, true);
    const scale = Number(await attribute(page, 'data-camera-scale'));
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, spread: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints:
          type === 'touchEnd'
            ? []
            : [
                { x: 640 - spread, y: 360, id: 1 },
                { x: 640 + spread, y: 360, id: 2 },
              ],
      });
    await touch('touchStart', 40);
    for (let spread = 50; spread <= 160; spread += 10) await touch('touchMove', spread);
    await touch('touchEnd', 0);
    await page.waitForFunction((s) => Number(document.querySelector('.tl-player')?.getAttribute('data-camera-scale')) > s * 1.5, scale);
    expect(await page.evaluate(() => (window as any).selections.length)).toBe(0);
    await page.close();
  });

  it('pans only by the remaining finger\'s own movement after a pinch ends (PAN-6686 pinch-rebase)', async () => {
    // CDP's Input.dispatchTouchEvent cannot cleanly lift one of two active
    // touches (it either lifts the wrong one or leaves a phantom second
    // point in the gesture code's own pointer map), so this dispatches
    // PointerEvents directly, as the PRD's implementation checkpoint
    // prescribes. wheelZoom: 'always' lets the one-finger move pan without
    // a prior engagement step; canvas.setPointerCapture/release are
    // replaced with no-ops because Chromium rejects synthetic pointer ids.
    const page = await mounted(undefined, true, 'always');
    await page.evaluate(() => {
      const canvas = document.querySelector('canvas.tl-canvas') as HTMLCanvasElement;
      canvas.setPointerCapture = () => {};
      canvas.releasePointerCapture = () => {};
      (window as any).__dispatchPointer = (type: string, id: number, x: number, y: number) => {
        const rect = canvas.getBoundingClientRect();
        canvas.dispatchEvent(
          new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: rect.left + x, clientY: rect.top + y, bubbles: true, cancelable: true, isPrimary: id === 1 }),
        );
      };
    });
    const dispatch = (type: string, id: number, x: number, y: number) => page.evaluate(([t, i, xx, yy]) => (window as any).__dispatchPointer(t, i, xx, yy), [type, id, x, y] as const);

    await dispatch('pointerdown', 1, 600, 360);
    await dispatch('pointerdown', 2, 700, 360);
    await dispatch('pointermove', 1, 580, 360);
    const before = await page.evaluate(() => (window as any).__tlDebug.directoryScreenPos('src'));
    await dispatch('pointerup', 2, 700, 360); // lift finger 2; finger 1 stays down at x=580
    await dispatch('pointermove', 1, 579, 360);
    const after = await page.evaluate(() => (window as any).__tlDebug.directoryScreenPos('src'));
    expect(after.x - before.x).toBeCloseTo(-1, 0);
    await dispatch('pointerup', 1, 579, 360);
    expect(await page.evaluate(() => (window as any).selections.length)).toBe(0);
    await page.close();
  });
});
