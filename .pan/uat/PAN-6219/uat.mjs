// PAN-6219 browser UAT. Usage, from the repository (playwright-core and its Chromium installed):
//
//   node .pan/uat/PAN-6219/uat.mjs <fixtureUrl> <dashboardOrigin> [outDir]
//
// <fixtureUrl> is what pan-6219-handoff-fixture.mjs printed (it must be reachable from the
// dashboard's server browser); screenshots go to [outDir] (default ./pan-6219-uat-out). The
// browser profile is a fresh directory inside [outDir], never a shared one.
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { chromium } from 'playwright-core';

const [FIXTURE, DASH_ARG, OUT_ARG] = process.argv.slice(2);
if (!FIXTURE || !DASH_ARG) {
  console.error('usage: uat.mjs <fixtureUrl> <dashboardOrigin> [outDir]');
  process.exit(2);
}
const DASH = new URL(DASH_ARG).origin;
const dir = resolve(OUT_ARG ?? 'pan-6219-uat-out');
mkdirSync(dir, { recursive: true });
const PROMPT = "This page links to Overdeck's Bots page";
const ctx = await chromium.launchPersistentContext(`${dir}/profile-${Date.now()}`, { headless: true, ignoreHTTPSErrors: true, viewport: { width: 1600, height: 1000 } });
const page = ctx.pages()[0] ?? (await ctx.newPage());
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
await page.goto(`${DASH}/`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4000);
await page.keyboard.press('Control+k');
await page.waitForTimeout(800);
await page.getByText('Open browser', { exact: true }).first().click();
await page.waitForTimeout(2000);
const address = page.getByPlaceholder('Search or type a URL');
if (!(await address.isVisible())) await page.getByRole('button', { name: 'Browser', exact: true }).click();
await address.waitFor({ timeout: 30000 });
log('pane open');
const go = async (url) => { await address.click(); await address.fill(url); await address.press('Enter'); };
await go(FIXTURE);
const canvas = page.locator('canvas').first();
await canvas.waitFor({ timeout: 30000 });
await page.waitForTimeout(4000);
await page.screenshot({ path: `${dir}/01-fixture.png` });
/** Clicks page CSS px (x, y) on the stream canvas. */
const clickPage = async (x, y) => {
  const box = await canvas.evaluate((c) => { const r = c.getBoundingClientRect(); return { left: r.left, top: r.top, w: r.width, h: r.height, cw: c.width, ch: c.height }; });
  const fit = Math.min(box.w / box.cw, box.h / box.ch);
  const ox = box.left + (box.w - box.cw * fit) / 2, oy = box.top + (box.h - box.ch * fit) / 2;
  log('canvas', JSON.stringify(box));
  await page.mouse.click(ox + x * fit, oy + y * fit);
};
const dialog = page.getByRole('dialog', { name: PROMPT });

// ac1: the hand-off prompt appears and the tab stays on the fixture.
await clickPage(280, 100);
await dialog.waitFor({ timeout: 10000 });
await page.waitForTimeout(1500);
log('ac1 prompt shown; dialog text:', (await dialog.innerText()).replace(/\n/g, ' | '));
log('ac1 tab address:', await address.inputValue());
await page.screenshot({ path: `${dir}/02-prompt.png` });
await dialog.getByRole('button', { name: 'Cancel' }).click();
await page.waitForTimeout(800);
log('after Cancel prompt count:', await dialog.count(), 'page url', page.url());

// ac3: the non-listed dashboard link shows no prompt and the blocked-address message.
await clickPage(280, 280);
await page.waitForTimeout(4000);
log('ac3 prompt count:', await dialog.count(), 'tab address:', await address.inputValue());
log('ac3 pane text:', (await page.locator('main').innerText().catch(() => '')).replace(/\n/g, ' | ').slice(0, 600));
await page.screenshot({ path: `${dir}/03-blocked.png` });

// ac2: back to the fixture, click the hand-off link again and Open.
await go(FIXTURE);
await page.waitForTimeout(4000);
await clickPage(280, 100);
await dialog.waitFor({ timeout: 10000 });
await dialog.getByRole('button', { name: 'Open' }).click();
await page.waitForURL(/\/bots\?connect=hermes/, { timeout: 15000 });
await page.waitForTimeout(3000);
log('ac2 dashboard url:', page.url());
await page.screenshot({ path: `${dir}/04-after-open.png` });
await ctx.close();
