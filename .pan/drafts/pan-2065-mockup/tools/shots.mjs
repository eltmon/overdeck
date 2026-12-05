// Screenshot every mockup state and check layout invariants.
// Run: node .pan/drafts/pan-2065-mockup/tools/shots.mjs   (uses system Chrome)
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const url = 'file://' + path.join(root, 'index.html');
const out = path.join(root, 'shots');
const only = process.argv[2] ? new RegExp(process.argv[2]) : null;

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--headless=new'] });
const problems = [];

async function newPage(width) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: 'light' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('request', (r) => { if (!r.url().startsWith('file://') && !r.url().startsWith('data:')) problems.push(`network: ${r.url()}`); });
  return page;
}

async function checks(page, label) {
  const r = await page.evaluate(() => {
    const vb = { w: innerWidth, h: innerHeight };
    const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
    return { vb, pop: box('#usage-popover'), modal: box('.modal'), footer: box('[data-testid="left-column-footer"]'), seg: box('.segcard'), hover: box('.hovercard'), app: box('#app') };
  });
  const inside = (b, name) => {
    if (!b) return;
    const W = Math.min(r.vb.w, r.app.r);
    if (b.l < -1 || b.t < -1 || b.r > W + 1 || b.b > r.vb.h + 1) problems.push(`${label}: ${name} outside viewport ${JSON.stringify(b)}`);
  };
  inside(r.pop, 'popover'); inside(r.modal, 'modal'); inside(r.seg, 'segcard');
  const hv = await page.$('.hovercard'); if (hv && await hv.isVisible()) inside(r.hover, 'hovercard');
  if (r.footer && Math.abs(r.footer.b - r.vb.h) > 1) problems.push(`${label}: footer bottom ${r.footer.b} != viewport ${r.vb.h}`);
}

const presets = await (async () => { const p = await newPage(1440); await p.goto(url); const ids = await p.evaluate(() => window.PRESETS.flatMap(([g, items]) => items.map(([id, l]) => [id, g, l]))); await p.context().close(); return ids; })();

let n = 0;
const page = await newPage(1440);
for (const [id] of presets) {
  n++;
  if (only && !only.test(id)) continue;
  await page.goto(url + '#shots=1');
  await page.evaluate((id) => window.applyPreset(id), id);
  await page.waitForTimeout(120);
  await checks(page, id);
  await page.screenshot({ path: path.join(out, `${String(n).padStart(2, '0')}-${id}.png`) });
}

// Real <900px drawer at 820x900 (media query path, no simulation).
if (!only || only.test('drawer-820')) {
  const p2 = await newPage(820);
  await p2.goto(url + '#shots=1&dr=1');
  await p2.waitForTimeout(120); await checks(p2, 'drawer-820');
  await p2.screenshot({ path: path.join(out, '90-drawer-820.png') });
  await p2.goto(url + '#shots=1&dr=1&pop=1');
  await p2.waitForTimeout(120); await checks(p2, 'drawer-820-pop');
  await p2.screenshot({ path: path.join(out, '91-drawer-820-popover.png') });
  await p2.goto(url + '#shots=1');
  await p2.waitForTimeout(120);
  await p2.screenshot({ path: path.join(out, '92-drawer-820-closed.png') });
  await p2.context().close();
}

// Reviewer panel itself.
if (!only || only.test('panel')) {
  await page.goto(url + '#panel=1');
  await page.evaluate(() => { window.S.panel = true; window.applyPreset('shell'); });
  await page.waitForTimeout(100);
  await page.screenshot({ path: path.join(out, '93-mockup-states-panel.png') });
}

// Real click paths.
if (!only || only.test('clicks')) {
  const p = await newPage(1440);
  await p.goto(url); // reviewer panel present (collapsed by default)
  if (!(await p.$('#mock-panel .mp-tab'))) problems.push('clicks: mockup panel tab missing');
  await p.click('.kpi-link');
  if (!(await p.$('.page-usage .chart'))) problems.push('clicks: Spend KPI did not open Usage → Cost');
  const before3 = await p.$$eval('.rk-row', (r) => r.length);
  await p.click('[data-action="usage-menu"][data-v="provider"]');
  await p.uncheck('[data-action="prov-filter"][data-v="codex"]');
  const after3 = await p.$$eval('.rk-row', (r) => r.length);
  if (after3 !== before3 - 1) problems.push(`clicks: provider filter did not hide Codex (${before3}→${after3})`);
  await p.check('[data-action="prov-filter"][data-v="codex"]');
  await p.click('.brand');
  const txt = async (sel) => (await p.textContent(sel)).replace(/\s+/g, ' ').trim();
  const before = await txt('.uw-chips');
  await p.click('.uw-chips');
  if (!(await p.$('#usage-popover'))) problems.push('clicks: widget did not open popover');
  await p.click('#usage-popover [data-action="unit"]');
  const afterUnit = await txt('.uw-chips');
  if (afterUnit === before) problems.push('clicks: Used/Left toggle did not change widget text');
  await p.click('#usage-popover [data-action="wmode"][data-v="detailed"]');
  if (!(await p.$('.uw-detailed'))) problems.push('clicks: Detailed did not switch the widget');
  await p.click('#usage-popover [data-action="drill"][data-id="codex"]');
  await p.click('#usage-popover [data-action="reset-confirm"]');
  if (!(await p.$('.modal'))) problems.push('clicks: Reset now did not open confirm');
  await p.click('.modal [data-action="reset-do"]');
  const credits = await txt('.dreset-text');
  if (!/^1 rate-limit reset available/.test(credits)) problems.push('clicks: reset did not consume a credit: ' + credits);
  await p.click('#usage-popover [data-action="drill-back"]');
  await p.click('#usage-popover [data-route="usage"]');
  if (!(await p.$('.page-usage'))) problems.push('clicks: popover footer did not open /usage');
  await p.click('[data-action="usage-set"][data-k="metric"][data-v="cost"]');
  if (!(await p.$('.chart'))) problems.push('clicks: Cost metric did not render chart');
  await p.click('[data-action="usage-set"][data-k="period"][data-v="7d"]');
  await p.click('[data-action="usage-set"][data-k="breakdown"][data-v="model"]');
  await p.click('[data-action="model-dialog"]');
  if (!(await p.$('.modal'))) problems.push('clicks: model row did not open dialog');
  await p.keyboard.press('Escape');
  await p.click('[data-action="route"][data-route="project"].brand');
  await p.click('[data-nav="usage"]');
  if (!(await p.$('.page-usage'))) problems.push('clicks: left-nav Usage did not route');
  await p.context().close();
}

await browser.close();
console.log(problems.length ? 'PROBLEMS:\n' + [...new Set(problems)].join('\n') : 'OK: no problems');
