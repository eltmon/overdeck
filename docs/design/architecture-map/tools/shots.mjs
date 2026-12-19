#!/usr/bin/env node
/**
 * PAN-6711 WI-6: screenshots of the architecture map mockup.
 *
 *   node docs/design/architecture-map/tools/shots.mjs
 *
 * Loads index.html from file:// in a fresh, isolated Chromium context (never
 * a shared or signed-in profile) at 1440x900 and writes five PNGs to
 * ../screenshots/. Exits 1 when the page makes any request that is not a
 * file: URL, logs a page error, or a checked element is missing.
 */
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const page = pathToFileURL(join(root, 'index.html')).href;
const outDir = join(root, 'screenshots');

const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

const SHOTS = [
  { file: 'deck-light.png', query: 'placement=deck&theme=light&view=map' },
  { file: 'deck-dark.png', query: 'placement=deck&theme=dark&view=map' },
  {
    file: 'box-selected-light.png',
    query: 'placement=deck&theme=light&view=map',
    async before(tab) {
      await tab.click('[data-box="cli"]');
      const eyebrows = await tab.locator('.side section > .eyebrow').allTextContents();
      for (const group of ['Plan items', 'Pull requests', 'Workspace', 'Commits']) {
        check(eyebrows.some((text) => text.startsWith(group)), `side panel lacks the ${group} group`);
      }
      const disabled = tab.locator('.side button.btn[disabled]');
      check((await disabled.count()) > 0, 'side panel has no disabled Open action for an open: null row');
      check((await disabled.first().getAttribute('title')) === "This file is not in this machine's checkout", 'disabled Open has the wrong tooltip');
    },
  },
  {
    file: 'full-page-light.png',
    query: 'placement=page&theme=light&view=map',
    async before(tab) {
      check((await tab.locator('.page-head select[aria-label="Project"]').count()) === 1, 'full page has no project picker');
    },
  },
  {
    file: 'entry-points-light.png',
    query: 'placement=deck&theme=light&view=entry',
    async before(tab) {
      const text = await tab.locator('.gallery').innerText();
      for (const needle of ['Project Home', 'Architecture map', 'Show on architecture map', 'view: http://localhost:3011/']) {
        check(text.toLowerCase().includes(needle.toLowerCase()), `entry points lack "${needle}"`);
      }
    },
  },
];

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch();
try {
  for (const shot of SHOTS) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const tab = await context.newPage();
    tab.on('request', (request) => {
      if (!request.url().startsWith('file:')) failures.push(`${shot.file}: network request to ${request.url()}`);
    });
    tab.on('pageerror', (error) => failures.push(`${shot.file}: page error ${error.message}`));
    await tab.goto(`${page}?${shot.query}`);
    check((await tab.locator('.box, .gallery').count()) > 0, `${shot.file}: nothing rendered from window.ARCH_MAP_FIXTURE`);
    if (shot.before) await shot.before(tab);
    await tab.screenshot({ path: join(outDir, shot.file) });
    console.log(`wrote screenshots/${shot.file}`);
    await context.close();
  }
} finally {
  await browser.close();
}

if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
