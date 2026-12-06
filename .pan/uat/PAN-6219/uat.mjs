import { chromium } from '/home/eltmon/Projects/overdeck/workspaces/feature-pan-6219/node_modules/playwright-core/index.mjs';
const dir = '/home/eltmon/.overdeck/tmp/claude-1000/s/260080633069/scratchpad/uat';
const FIXTURE = process.argv[2];
const DASH = 'https://feature-pan-6219.overdeck.localhost';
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
