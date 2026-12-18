/**
 * PAN-6668 WI-15: the token spend report's "Explore it live" view in
 * headless Chromium. It serves docs/token-spend-report/ from 127.0.0.1 and
 * aborts every other request (CDN scripts and fonts), so the charts do not
 * render here; that is expected (H6). The live view must load nothing until
 * its button is clicked.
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
async function openReport(options: { failData?: boolean } = {}): Promise<{ page: Page; requests: string[] }> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    if (options.failData && url.pathname.endsWith('/timelapse/data.json')) return route.fulfill({ status: 404, body: 'gone' });
    return route.continue();
  });
  await page.goto(baseUrl, { waitUntil: 'load' });
  return { page, requests };
}

describe('token spend report live timelapse (PAN-6668 WI-15)', { timeout: 60_000 }, () => {
  it('requests nothing under timelapse/ before the button is clicked', async () => {
    const { page, requests } = await openReport();
    await page.locator('#live-timelapse').scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(requests.filter((url) => url.includes('timelapse/'))).toEqual([]);
    await page.close();
  });

  it('keeps the video above the live view', async () => {
    const { page } = await openReport();
    const order = await page.evaluate(() => {
      const section = document.getElementById('live-timelapse')?.closest('section');
      const video = section?.querySelector('video source[src="gource.mp4"]')?.closest('video');
      const live = document.getElementById('live-timelapse');
      if (!video || !live) return null;
      return Boolean(video.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(order).toBe(true);
    await page.close();
  });

  it('loads the player and the data on click and mounts the player', async () => {
    const { page, requests } = await openReport();
    await page.locator('#live-timelapse-load').click();
    await page.locator('#live-timelapse-stage .tl-player canvas').waitFor({ state: 'attached', timeout: 60_000 });
    expect(requests.some((url) => url.endsWith('/timelapse/player.js'))).toBe(true);
    expect(requests.some((url) => url.endsWith('/timelapse/data.json'))).toBe(true);
    expect(await page.locator('#live-timelapse-load').isHidden()).toBe(true);
    const valueText = await page.locator('#live-timelapse-stage input.tl-range').getAttribute('aria-valuetext');
    expect(valueText).toMatch(/^[A-Z][a-z]+ \d{4}$/);
    await page.close();
  });

  it('re-enables the button with a retry message when data.json fails', async () => {
    const { page } = await openReport({ failData: true });
    const button = page.locator('#live-timelapse-load');
    await button.click();
    await page.waitForFunction(() => {
      const b = document.getElementById('live-timelapse-load') as HTMLButtonElement | null;
      return b !== null && !b.disabled;
    });
    expect(await button.textContent()).toBe('Could not load the live view. Try again.');
    expect(await page.locator('#live-timelapse-stage').isHidden()).toBe(true);
    await page.close();
  });
});
