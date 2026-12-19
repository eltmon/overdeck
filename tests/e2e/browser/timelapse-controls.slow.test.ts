/**
 * PAN-6668 WI-9: the timelapse control bar in headless Chromium: Tab order
 * and accessible names, Space and the speed buttons, the rail slider, and
 * the Focus directory input with Escape.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/timelapse-controls.slow.test.ts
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

async function mounted(): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(harness.url);
  await page.evaluate(() => {
    const w = window as unknown as Record<string, any>;
    w.controller = w.OverdeckTimelapse.mount(document.getElementById('app'), w.fixture, { autoplay: false, debug: true });
    w.controller.seek(w.controller.getStats().endT);
  });
  return page;
}

/** Mounts the player into a host div of the given CSS pixel width (controls-wrap: FR-4). */
async function mountedAtWidth(width: number): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(harness.url);
  await page.evaluate((hostWidth) => {
    const app = document.getElementById('app')!;
    app.style.width = `${hostWidth}px`;
    app.style.height = '400px';
    const w = window as unknown as Record<string, any>;
    w.controller = w.OverdeckTimelapse.mount(app, w.fixture, { autoplay: false, debug: true });
    w.controller.seek(w.controller.getStats().endT);
  }, width);
  return page;
}

/**
 * Mounts the top page's OverdeckTimelapse into a same-origin iframe's own
 * document, so the player's elements belong to a different realm than the
 * top window that ran mount() (realm-instanceof: the control/gesture code
 * must use that document's own HTMLInputElement/HTMLButtonElement/Node,
 * never the top window's).
 */
async function mountedInIframe(): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(harness.url);
  await page.evaluate(() => {
    const iframe = document.createElement('iframe');
    iframe.id = 'test-frame';
    document.body.appendChild(iframe);
    const idoc = iframe.contentDocument!;
    idoc.open();
    idoc.write('<!DOCTYPE html><html><body><div id="app2" style="width:1280px;height:720px"></div></body></html>');
    idoc.close();
    const w = window as unknown as Record<string, any>;
    w.iframeController = w.OverdeckTimelapse.mount(idoc.getElementById('app2'), w.fixture, { autoplay: false, debug: true });
    w.iframeController.seek(w.iframeController.getStats().endT);
  });
  return page;
}

const EXPECTED_NAMES = [
  'Codebase timelapse',
  'Timeline position',
  'Play',
  'Speed 0.5x',
  'Speed 1x',
  'Speed 2x',
  'Speed 4x',
  'Zoom in',
  'Zoom out',
  'Reset view',
  'Focus directory',
];

describe('timelapse controls (PAN-6668 WI-9)', { timeout: 60_000 }, () => {
  it('reaches every control with Tab, in layout order, each with an accessible name', async () => {
    const page = await mounted();
    const names: string[] = [];
    // Other rail stops (milestone ticks) sit between the slider and the control bar.
    for (let i = 0; i < 40 && names[names.length - 1] !== 'Focus directory'; i++) {
      await page.keyboard.press('Tab');
      names.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? ''));
    }
    const positions = EXPECTED_NAMES.map((name) => names.indexOf(name));
    expect(positions.every((index) => index !== -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(names.every((name) => name.trim().length > 0)).toBe(true);
    await page.close();
  });

  it('toggles Play and Pause with Space and marks the pressed speed', async () => {
    const page = await mounted();
    const playButton = page.locator('button.tl-play');
    await page.locator('canvas.tl-canvas').focus();
    await page.keyboard.press('Space');
    await expect(playButton.getAttribute('aria-label')).resolves.toBe('Pause');
    await page.keyboard.press('Space');
    await expect(playButton.getAttribute('aria-label')).resolves.toBe('Play');
    await page.getByRole('button', { name: 'Speed 4x' }).click();
    const pressed = await page.evaluate(() =>
      [...document.querySelectorAll('button[data-speed]')].map((b) => [b.getAttribute('aria-label'), b.getAttribute('aria-pressed')]),
    );
    expect(pressed).toEqual([
      ['Speed 0.5x', 'false'],
      ['Speed 1x', 'false'],
      ['Speed 2x', 'false'],
      ['Speed 4x', 'true'],
    ]);
    await page.close();
  });

  it('seeks when the rail value is set and labels it with the month', async () => {
    const page = await mounted();
    const target = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      const first = w.fixture.events[0].t;
      const t = first + (w.controller.getStats().endT - first) * 0.3;
      const rail = document.querySelector('input.tl-range') as HTMLInputElement;
      rail.value = String(t);
      rail.dispatchEvent(new Event('input', { bubbles: true }));
      rail.dispatchEvent(new Event('change', { bubbles: true }));
      return t;
    });
    await page.waitForFunction((t) => Math.abs((window as any).controller.getStats().t - t) < 1, target);
    const valueText = await page.locator('input.tl-range').getAttribute('aria-valuetext');
    expect(valueText).toMatch(/^[A-Z][a-z]+ \d{4}$/);
    await page.close();
  });

  it('focuses a typed directory on Enter and returns to auto on Escape', async () => {
    const page = await mounted();
    const root = page.locator('.tl-player');
    await expect(root.getAttribute('data-camera-mode')).resolves.toBe('auto');
    await page.getByRole('combobox', { name: 'Focus directory' }).fill('src/core');
    await page.keyboard.press('Enter');
    await expect(root.getAttribute('data-camera-mode')).resolves.toBe('focus');
    await page.keyboard.press('Escape');
    await expect(root.getAttribute('data-camera-mode')).resolves.toBe('auto');
    await page.close();
  });

  it('mounted in a same-origin iframe: Space in the Focus directory input types a space, not Play', async () => {
    const page = await mountedInIframe();
    const frame = page.frameLocator('#test-frame');
    await frame.getByRole('combobox', { name: 'Focus directory' }).click();
    await page.keyboard.press('Space');
    await page.keyboard.type('src');
    await expect(frame.getByRole('combobox', { name: 'Focus directory' }).inputValue()).resolves.toBe(' src');
    expect(await page.evaluate(() => (window as any).iframeController.getStats().playing)).toBe(false);
    await page.close();
  });

  it('mounted in a same-origin iframe: Space on the Zoom in button zooms, not Play', async () => {
    const page = await mountedInIframe();
    const frame = page.frameLocator('#test-frame');
    const readScale = () =>
      page.evaluate(() => (document.getElementById('test-frame') as HTMLIFrameElement).contentDocument?.querySelector('.tl-player')?.getAttribute('data-camera-scale') ?? null);
    const scale0 = await readScale();
    await frame.getByRole('button', { name: 'Zoom in' }).focus();
    await page.keyboard.press('Space');
    await page.waitForFunction(
      (s) => (document.getElementById('test-frame') as HTMLIFrameElement).contentDocument?.querySelector('.tl-player')?.getAttribute('data-camera-scale') !== s,
      scale0,
    );
    expect(await page.evaluate(() => (window as any).iframeController.getStats().playing)).toBe(false);
    await page.close();
  });

  it('wraps the control bar onto a second row in a narrow player (PAN-6686 controls-wrap)', async () => {
    const page = await mountedAtWidth(360);
    const playerBox = await page.locator('.tl-player').boundingBox();
    const resetBox = await page.getByRole('button', { name: 'Reset view' }).boundingBox();
    const playBox = await page.getByRole('button', { name: 'Play' }).boundingBox();
    if (!playerBox || !resetBox || !playBox) throw new Error('missing bounding box');
    for (const label of ['Play', 'Speed 0.5x', 'Speed 1x', 'Speed 2x', 'Speed 4x', 'Zoom in', 'Zoom out', 'Reset view']) {
      const box = await page.getByRole('button', { name: label }).boundingBox();
      if (!box) throw new Error(`missing bounding box for ${label}`);
      expect(box.x + box.width).toBeLessThanOrEqual(playerBox.x + playerBox.width + 0.5);
    }
    const focusBox = await page.getByRole('combobox', { name: 'Focus directory' }).boundingBox();
    if (!focusBox) throw new Error('missing bounding box for Focus directory');
    expect(focusBox.x + focusBox.width).toBeLessThanOrEqual(playerBox.x + playerBox.width + 0.5);
    expect(resetBox.y).toBeGreaterThan(playBox.y);
    await page.close();
  });

  it('keeps the control bar on one row in a wide player (PAN-6686 controls-wrap)', async () => {
    const page = await mountedAtWidth(1200);
    const playBox = await page.getByRole('button', { name: 'Play' }).boundingBox();
    const resetBox = await page.getByRole('button', { name: 'Reset view' }).boundingBox();
    const focusBox = await page.getByRole('combobox', { name: 'Focus directory' }).boundingBox();
    if (!playBox || !resetBox || !focusBox) throw new Error('missing bounding box');
    expect(Math.abs(resetBox.y - playBox.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(focusBox.y - playBox.y)).toBeLessThanOrEqual(1);
    await page.close();
  });
});
