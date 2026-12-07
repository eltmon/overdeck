#!/usr/bin/env node
// render-bot-icon.mjs — render Overdeck's icon for ChatGPT's custom-plugin icon field (PAN-6236 FR-4).
//
// ChatGPT's Add custom MCP server form takes an optional icon: a PNG, 256 px or larger, at most
// 10 KB. The PWA icons do not fit (icon-512.png is over 10 KB, icon-192.png is under 256 px), so
// this script renders Overdeck's control-ring mark (src/dashboard/frontend/public/favicon.svg) at
// 256x256 on the PWA icons' #202020 background with Playwright's Chromium, and writes
// src/dashboard/frontend/public/icons/overdeck-icon-256.png. It prints the byte size and exits 1
// when the PNG is over 10,240 bytes. Connect a bot and the Bots page offer the PNG with
// Download icon; botSnippets.test.ts fails if the committed PNG breaks either limit.
//
// Usage (from the repo root):
//   node scripts/render-bot-icon.mjs
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const SIZE = 256;
const MAX_BYTES = 10_240;
const BACKGROUND = '#202020';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(root, 'src/dashboard/frontend/public');
const outPath = join(publicDir, 'icons/overdeck-icon-256.png');

const svg = (await readFile(join(publicDir, 'favicon.svg'), 'utf8')).replace('<svg ', `<svg width="${SIZE}" height="${SIZE}" `);
const html = `<!DOCTYPE html><html><body style="margin:0;background:${BACKGROUND}">${svg}</body></html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE }, deviceScaleFactor: 1 });
  await page.setContent(html);
  const png = await page.screenshot({ clip: { x: 0, y: 0, width: SIZE, height: SIZE } });
  await writeFile(outPath, png);
  console.log(`${outPath}: ${png.length} bytes`);
  if (png.length > MAX_BYTES) {
    console.error(`Over ChatGPT's ${MAX_BYTES}-byte icon limit.`);
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
