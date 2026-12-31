/**
 * PAN-6668 WI-15: the token spend report explorer in
 * headless Chromium. It serves docs/token-spend-report/ from 127.0.0.1 and
 * aborts every other request (CDN scripts and fonts), so the charts do not
 * render here; that is expected (H6). The explorer loads and starts on scroll.
 *
 * PAN-6688 WI-10: a plain wheel over the player scrolls the page; Ctrl +
 * wheel, or a wheel after a click on the player, zooms.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/token-report-timelapse.slow.test.ts
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { CHROMIUM_ARGS } from '../fixtures/timelapse-harness.js';

const REPORT_DIR = join(process.cwd(), 'docs/token-spend-report');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.txt': 'text/plain; charset=utf-8',
};

let browser: Browser;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  for (const file of ['index.html', 'timelapse/player.js', 'timelapse/data.json']) {
    if (!existsSync(join(REPORT_DIR, file))) throw new Error(`docs/token-spend-report/${file} is missing`);
  }
  server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    const file = normalize(join(REPORT_DIR, path === '/' ? 'index.html' : path));
    if (!file.startsWith(REPORT_DIR + sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream');
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch({ args: CHROMIUM_ARGS });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

/** Opens the report with off-host requests aborted; returns the page and the list of requested URLs. */
async function openReport(options: { failData?: boolean; height?: number; debug?: boolean; touch?: boolean } = {}): Promise<{ page: Page; requests: string[] }> {
  const page = await browser.newPage({ hasTouch: options.touch, viewport: { width: options.touch ? 390 : 1280, height: options.height ?? 900 } });
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    if (options.failData && url.pathname.endsWith('/timelapse/data.json')) {
      options.failData = false;
      return route.fulfill({ status: 404, body: 'gone' });
    }
    return route.continue();
  });
  await page.goto(options.debug ? `${baseUrl}?debug=1` : baseUrl, { waitUntil: 'load' });
  return { page, requests };
}

describe('token spend report live timelapse (PAN-6668 WI-15)', { timeout: 60_000 }, () => {
  it('defers the explorer until visible and omits the video and obsolete sections', async () => {
    const { page, requests } = await openReport();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(requests.filter((url) => url.includes('timelapse/') || url.endsWith('.mp4'))).toEqual([]);
    expect(await page.locator('video').count()).toBe(0);
    expect(await page.locator('body').innerText()).not.toMatch(/Caveman|Coverage boundary|Post-Rebrand Reconstruction/i);
    await page.close();
  });

  it('plays on scroll even without Chart.js and preserves a manual pause on return', async () => {
    const { page, requests } = await openReport({ debug: true });
    const box = page.locator('#live-timelapse');
    await box.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const stats = (window as any).__tl?.getStats();
      return stats?.playing && stats.t > stats.startT;
    });
    await page.evaluate(() => (window as any).__tl.pause());
    await page.locator('h1').scrollIntoViewIfNeeded();
    await box.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => (window as any).__tl.getStats().playing)).toBe(false);
    expect(await box.locator('canvas.tl-canvas').count()).toBe(1);
    for (const file of ['player.js', 'data.json']) {
      expect(requests.filter((url) => url.endsWith('/timelapse/' + file))).toHaveLength(1);
    }
    expect(await box.locator('input.tl-range').getAttribute('aria-valuetext')).toMatch(/^[A-Z][a-z]+ \d{4}$/);
    await page.close();
  });

  it('fits the mobile viewport and exposes playback controls without a load button', async () => {
    const { page } = await openReport({ touch: true, height: 844 });
    await page.locator('#live-timelapse').scrollIntoViewIfNeeded();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    expect(await page.getByRole('button', { name: 'Play', exact: true }).isVisible()).toBe(true);
    expect(await page.locator('#live-timelapse-help').textContent()).toContain('Pinch to zoom');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.close();
  });

  it('mounts paused when the visitor prefers reduced motion', async () => {
    const { page } = await openReport({ debug: true });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('#live-timelapse').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => Boolean((window as any).__tl));
    expect(await page.evaluate(() => (window as any).__tl.getStats().playing)).toBe(false);
    await page.close();
  });

  it('offers a working retry when the initial history request fails', async () => {
    const { page } = await openReport({ failData: true });
    await page.locator('#live-timelapse').scrollIntoViewIfNeeded();
    const retry = page.getByRole('button', { name: /try again/i });
    await retry.click();
    await page.locator('#live-timelapse-stage canvas.tl-canvas').waitFor();
    expect(await retry.isHidden()).toBe(true);
    await page.close();
  });

  it('scrolls the page on a plain wheel over the player and zooms with Ctrl + wheel or after a click', async () => {
    const { page } = await openReport({ height: 720, debug: true });
    await page.locator('#live-timelapse').scrollIntoViewIfNeeded();
    await page.waitForFunction(() => Boolean((window as any).__tl), undefined, { timeout: 60_000 });
    // Pause at the end so the auto camera stops moving, then wait until the scale holds for 20 frames.
    await page.evaluate(() => {
      const tl = (window as any).__tl;
      tl.pause();
      tl.seek(tl.getStats().endT);
    });
    await page.waitForFunction(
      () =>
        new Promise<boolean>((resolve) => {
          const read = () => document.querySelector('.tl-player')?.getAttribute('data-camera-scale');
          const first = read();
          let left = 20;
          const step = () => (--left === 0 ? resolve(read() === first) : requestAnimationFrame(step));
          requestAnimationFrame(step);
        }),
      undefined,
      { timeout: 30_000 },
    );
    const canvas = page.locator('#live-timelapse-stage canvas.tl-canvas');
    /** Brings the canvas back into view (a page scroll moves it) and hovers its center. */
    const hoverCenter = async () => {
      await canvas.scrollIntoViewIfNeeded();
      const box = await canvas.boundingBox();
      if (!box) throw new Error('no canvas box');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      return box;
    };
    const scale = () => page.locator('.tl-player').getAttribute('data-camera-scale');
    const scrollY = () => page.evaluate(() => window.scrollY);

    await hoverCenter();
    const scale0 = await scale();
    const scroll0 = await scrollY();
    expect(scroll0).toBeGreaterThan(300);
    await page.mouse.wheel(0, -300);
    await page.waitForFunction((y) => window.scrollY < y, scroll0);
    expect(await scale()).toBe(scale0);
    await page.locator('.tl-hint.tl-show').waitFor({ state: 'visible' });

    await hoverCenter();
    const scroll1 = await scrollY();
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -300);
    await page.keyboard.up('Control');
    await page.waitForFunction((s) => document.querySelector('.tl-player')?.getAttribute('data-camera-scale') !== s, scale0);
    expect(await scrollY()).toBe(scroll1);

    const box = await hoverCenter();
    // An empty corner, so the click engages the player without focusing a directory.
    await page.mouse.click(box.x + 5, box.y + 5);
    await hoverCenter();
    const scale1 = await scale();
    await page.mouse.wheel(0, -300);
    await page.waitForFunction((s) => document.querySelector('.tl-player')?.getAttribute('data-camera-scale') !== s, scale1);

    const help = page.locator('#live-timelapse-help');
    expect(await help.isVisible()).toBe(true);
    expect(await help.textContent()).toBe('Ctrl or ⌘ + scroll to zoom. Click the timelapse to zoom with the wheel alone.');
    await page.close();
  });
});
