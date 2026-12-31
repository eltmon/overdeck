#!/usr/bin/env node
/**
 * Screenshots of the report's live timelapse (PAN-6668) at 25%, 60% and
 * 100% of history, at 1280x720 and 390x844: six PNGs named
 * timelapse-<width>-<pct>.png. It opens the report with ?debug=1, scrolls
 * the explorer into view, pauses, seeks and captures the player's stage.
 *
 * Usage: node scripts/token-report/shoot-timelapse.mjs [--out <dir>]
 *   (default .pan/uat/pan-6668)
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { openLiveView, serveReport } from './report-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outIndex = process.argv.indexOf('--out');
const OUT = resolve(outIndex === -1 ? join(ROOT, '.pan', 'uat', 'pan-6668') : process.argv[outIndex + 1]);
const VIEWPORTS = [
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
];
const POINTS = [25, 60, 100];

await mkdir(OUT, { recursive: true });
const report = await serveReport();
const browser = await chromium.launch();
try {
  for (const viewport of VIEWPORTS) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
    await page.goto(`${report.url}?debug=1`, { waitUntil: 'load' });
    await openLiveView(page);
    await page.evaluate(() => window.__tl.pause());
    for (const pct of POINTS) {
      await page.evaluate((fraction) => {
        const controller = window.__tl;
        controller.seek(0);
        const first = controller.getStats().t;
        const end = controller.getStats().endT;
        controller.seek(first + (end - first) * fraction);
      }, pct / 100);
      // Let the camera and the layout finish settling (about one second of frames).
      await page.evaluate(
        () =>
          new Promise((done) => {
            let left = 60;
            const step = () => (--left <= 0 ? done() : requestAnimationFrame(step));
            requestAnimationFrame(step);
          }),
      );
      const file = join(OUT, `timelapse-${viewport.width}-${pct}.png`);
      await page.locator('#live-timelapse-stage').screenshot({ path: file });
      console.log(file);
    }
    await page.close();
  }
} finally {
  await browser.close();
  await report.close();
}
