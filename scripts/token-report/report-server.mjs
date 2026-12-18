/**
 * A static server for docs/token-spend-report/ on 127.0.0.1, used by the
 * timelapse measurement and screenshot scripts (PAN-6668).
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPORT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'token-spend-report');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.txt': 'text/plain; charset=utf-8',
};

/** Starts the server; resolves to { url, close() }. */
export async function serveReport() {
  const server = createServer((req, res) => {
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Clicks "Explore it live" and waits for the debug controller (the page must be opened with ?debug=1). */
export async function openLiveView(page) {
  await page.locator('#live-timelapse').scrollIntoViewIfNeeded();
  await page.locator('#live-timelapse-load').click();
  await page.waitForFunction(() => Boolean(window.__tl), undefined, { timeout: 120_000, polling: 250 });
}
