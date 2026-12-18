#!/usr/bin/env node
/**
 * D22 frame-rate run for the report's live timelapse (PAN-6668): headless
 * Chromium with default flags (vsync on), 1280x720 at deviceScaleFactor 1.
 * It opens the report with ?debug=1, clicks "Explore it live", seeks to the
 * first event, plays the whole history at 1x until the player stops at endT,
 * and reports frames / elapsed seconds and the 95th-percentile frame time
 * from the player's own stats. The pass bar is an average of 55 fps or more.
 *
 * Usage: node scripts/token-report/measure-timelapse-fps.mjs [--out <file>]
 *   (default .pan/uat/pan-6668/fps.json)
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { openLiveView, serveReport } from './report-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const outIndex = process.argv.indexOf('--out');
const OUT = resolve(outIndex === -1 ? join(ROOT, '.pan', 'uat', 'pan-6668', 'fps.json') : process.argv[outIndex + 1]);
const VIEWPORT = { width: 1280, height: 720 };

const report = await serveReport();
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  await page.goto(`${report.url}?debug=1`, { waitUntil: 'load' });
  await openLiveView(page);
  await page.evaluate(() => {
    const controller = window.__tl;
    controller.pause();
    controller.setSpeed(1);
    controller.seek(0); // seek clamps to the first event
    controller.play();
  });
  // Poll once a second so the wait itself costs no frames.
  await page.waitForFunction(
    () => {
      const stats = window.__tl.getStats();
      return !stats.playing && stats.t === stats.endT;
    },
    undefined,
    { timeout: 15 * 60_000, polling: 1000 },
  );
  const stats = await page.evaluate(() => window.__tl.getStats());
  const seconds = stats.elapsedMs / 1000;
  const result = {
    fps: Math.round((stats.frames / seconds) * 10) / 10,
    p95FrameMs: Math.round(stats.p95FrameMs * 10) / 10,
    frames: stats.frames,
    seconds: Math.round(seconds * 10) / 10,
    viewport: VIEWPORT,
    chromium: browser.version(),
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
  if (result.fps < 55) {
    console.error(`average ${result.fps} fps is under the 55 fps bar`);
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  await report.close();
}
