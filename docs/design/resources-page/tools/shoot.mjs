// Screenshots and checks for the PAN-5857 Resources page mockup.
//   node docs/design/resources-page/tools/shoot.mjs
// Fresh headless Chromium, no persistent profile, one context per state.
// Writes 10 PNGs to ../screenshots/ and fails (exit 1) when any check fails:
//   - Geist and Geist Mono load (document.fonts.check) in every state
//   - no console error, page error or failed request in every state
//   - at 390 px, document.documentElement.scrollWidth <= 390
//   - many-panes at 1600 px with long groups collapsed: scrollHeight < 6000
//   - many-panes: every action id of PRD §6 exists as [data-action] and opens
//     role="dialog" (a toast for the two navigation ids); attention-* is
//     checked per fixture
//   - no rendered text matches /deep[- ]?wipe/i outside the reclaim-workspace
//     dialog
//   - #paying is hidden in empty and disk-full
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const indexUrl = pathToFileURL(path.join(root, 'index.html')).href;
const outDir = path.join(root, 'screenshots');
fs.mkdirSync(outDir, { recursive: true });

const FIXTURES = ['many-panes', 'empty', 'disk-full'];
const THEMES = ['light', 'dark'];
const NAV_IDS = new Set(['agent-open-conversation', 'agent-open-issue']);
const CATALOG = [
  'agent-stop', 'agent-release', 'agent-open-conversation', 'agent-open-issue',
  'finished-release-all', 'pane-close', 'panes-close-all-idle',
  'process-kill', 'process-kill-tree', 'issue-release-all', 'bulk-action',
  'fly-stop', 'fly-destroy', 'sprite-stop', 'sprite-destroy',
  'stack-stop', 'stack-teardown',
  'reclaim-docker-volumes', 'reclaim-docker-images', 'reclaim-docker-build-cache',
  'reclaim-workspace', 'reclaim-venv', 'reclaim-cache-npm', 'reclaim-cache-bun', 'reclaim-cache-uv',
];
const DEEP_WIPE = /deep[- ]?wipe/i;

const results = [];
const shots = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
}

const browser = await chromium.launch();

async function openState({ fixture, theme, width, height, mobile = false }) {
  const context = await browser.newContext({
    viewport: { width, height },
    ...(mobile ? { isMobile: true, hasTouch: true } : {}),
  });
  const page = await context.newPage();
  const problems = [];
  page.on('console', (msg) => { if (msg.type() === 'error') problems.push(`console: ${msg.text()}`); });
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
  page.on('requestfailed', (req) => problems.push(`failed request: ${req.url().slice(0, 100)}`));
  await page.goto(`${indexUrl}#fixture=${fixture}&theme=${theme}&prov=1&machines=strip`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
  return { context, page, problems };
}

// page.screenshot can fail transiently with "Unable to capture screenshot".
async function screenshot(page, file, fullPage) {
  for (let attempt = 0; ; attempt++) {
    try {
      await page.screenshot({ path: path.join(outDir, file), fullPage });
      shots.push(file);
      return;
    } catch (err) {
      if (attempt >= 4) throw err;
      await page.waitForTimeout(500);
    }
  }
}

async function stateChecks(label, page, problems) {
  const fonts = await page.evaluate(() => [
    document.fonts.check('500 13px "Geist Variable"'),
    document.fonts.check('500 13px "Geist Mono Variable"'),
  ]);
  check(`${label}: fonts load (Geist ${fonts[0]}, Geist Mono ${fonts[1]})`, fonts[0] && fonts[1]);
  check(`${label}: no console errors or failed requests`, problems.length === 0, problems.join('; '));
  const text = await page.evaluate(() => document.body.innerText);
  check(`${label}: no deep-wipe text on the page`, !DEEP_WIPE.test(text));
}

// Clicks a button from page script (works for buttons inside collapsed
// groups) and reports what opened, then closes it.
async function clickAndRead(page, selector) {
  return page.evaluate((sel) => {
    document.querySelectorAll('[data-toast]').forEach((t) => t.parentNode.removeChild(t));
    const btn = document.querySelector(sel);
    if (!btn) return { found: false };
    btn.click();
    const dialog = document.querySelector('[role="dialog"]');
    const toast = document.querySelector('[data-toast]');
    const out = {
      found: true,
      dialog: Boolean(dialog),
      dialogFor: dialog ? dialog.getAttribute('data-confirm-for') : null,
      text: dialog ? dialog.innerText : toast ? toast.textContent : '',
      toast: Boolean(toast),
    };
    if (dialog) dialog.querySelector('[data-dialog-close]').click();
    return out;
  }, selector);
}

try {
  // 1. Every fixture x theme at 1600.
  for (const fixture of FIXTURES) {
    for (const theme of THEMES) {
      const label = `${fixture} ${theme} 1600`;
      const { context, page, problems } = await openState({ fixture, theme, width: 1600, height: 1000 });
      await stateChecks(label, page, problems);
      if (fixture === 'many-panes') {
        const h = await page.evaluate(() => document.documentElement.scrollHeight);
        check(`${label}: page height ${h} px < 6000 with long groups collapsed`, h < 6000);
      }
      if (fixture !== 'many-panes') {
        const hidden = await page.evaluate(() => document.getElementById('paying').hidden);
        check(`${label}: #paying hidden`, hidden);
      }
      const attention = await page.evaluate(() => Array.from(document.querySelectorAll('[data-action^="attention-"]')).map((b) => b.getAttribute('data-action')));
      for (const id of attention) {
        const r = await clickAndRead(page, `[data-action="${id}"]`);
        check(`${label}: ${id} opens a dialog or toast`, r.dialog || r.toast);
      }
      await screenshot(page, `${fixture}-${theme}-1600.png`, true);
      await context.close();
    }
  }

  // 2. many-panes at 390 (phone).
  for (const theme of THEMES) {
    const label = `many-panes ${theme} 390`;
    const { context, page, problems } = await openState({ fixture: 'many-panes', theme, width: 390, height: 844, mobile: true });
    await stateChecks(label, page, problems);
    const w = await page.evaluate(() => document.documentElement.scrollWidth);
    check(`${label}: scrollWidth ${w} <= 390`, w <= 390);
    await screenshot(page, `many-panes-${theme}-390.png`, true);
    await context.close();
  }

  // 3. Action catalog, deep-wipe in dialogs, confirmation and refusal shots.
  {
    const { context, page, problems } = await openState({ fixture: 'many-panes', theme: 'light', width: 1600, height: 1000 });
    for (const id of CATALOG) {
      if (id === 'bulk-action') {
        await page.evaluate(() => document.querySelector('[data-slot="held-groups"] .row-check').click());
      }
      const r = await clickAndRead(page, `[data-action="${id}"]`);
      if (!r.found) {
        check(`catalog: ${id} exists as [data-action]`, false);
        continue;
      }
      const opened = NAV_IDS.has(id) ? r.toast : r.dialog;
      check(`catalog: ${id} opens ${NAV_IDS.has(id) ? 'a navigation toast' : 'its dialog'}`, opened, r.text.slice(0, 80));
      if (r.dialog && id !== 'reclaim-workspace') check(`catalog: no deep-wipe text in the ${id} dialog`, !DEEP_WIPE.test(r.text));
      if (id === 'bulk-action') await page.evaluate(() => window.Mock.selection.clear());
    }
    const ws = await clickAndRead(page, '[data-action="reclaim-workspace"]');
    check('catalog: reclaim-workspace dialog says "normal workspace removal, not deep-wipe"', /normal workspace removal, not deep-wipe/.test(ws.text));
    check(`many-panes light 1600 (after actions): no console errors`, problems.length === 0, problems.join('; '));

    // A filled confirmation step: Release everything for the largest issue.
    await page.evaluate(() => document.querySelector('.held-row:not([data-row-id="issue:PAN-5834"]) [data-action="issue-release-all"]').click());
    await page.waitForTimeout(300);
    await screenshot(page, 'confirm-issue-release-all-light-1600.png', false);
    await page.keyboard.press('Escape');

    // The refusal state: Release everything for the merging issue.
    await page.evaluate(() => window.Mock.highlight('issue:PAN-5834'));
    await page.waitForTimeout(1200); // let the smooth scroll settle before the shot
    await page.evaluate(() => document.querySelector('[data-row-id="issue:PAN-5834"] [data-action="issue-release-all"]').click());
    await page.waitForTimeout(300);
    const refusal = await page.evaluate(() => {
      const d = document.querySelector('[role="dialog"]');
      return d ? { text: d.innerText, confirm: Boolean(d.querySelector('[data-dialog-confirm]')) } : null;
    });
    check('refusal: merge-in-progress dialog has its reason and no Confirm button',
      Boolean(refusal) && /Refused: a merge run is in progress for PAN-5834 \(#5834\)/.test(refusal.text) && !refusal.confirm);
    await screenshot(page, 'refusal-merge-running-light-1600.png', false);
    await context.close();
  }
} finally {
  await browser.close();
}

console.log('Screenshots');
for (const file of shots) {
  const size = fs.statSync(path.join(outDir, file)).size;
  console.log(`  docs/design/resources-page/screenshots/${file}  ${(size / 1024).toFixed(0)} KB`);
}
console.log('Checks');
for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.name}${!r.ok && r.detail ? ` (${r.detail})` : ''}`);
const failed = results.filter((r) => !r.ok);
check('10 screenshots written', shots.length === 10);
if (shots.length !== 10) console.log(`  FAIL 10 screenshots written (${shots.length})`);
else console.log('  PASS 10 screenshots written');
if (failed.length || shots.length !== 10) {
  console.error(`${failed.length} check(s) failed`);
  process.exit(1);
}
