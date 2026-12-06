// Click crawl, checks and screenshots for the PAN-6036 browser mockup (WI-12).
//   node docs/design/browser/tools/shoot.mjs
// Launches its own headless browser (tools/launch.mjs: no persistent profile,
// never another agent's browser) with one fresh 1600×1000 context.
//
// 1. Click crawl: from entry.conversation under four start configurations
//    (default, engine=missing, os=mac, os=win) it follows rendered [data-go]
//    links breadth-first with real pointer clicks, replaying each state's
//    click path from a fresh load. Only links a user could click count:
//    visible, enabled and not covered. data-jump links are ignored. Every STATE_CATALOG id
//    must be reached in at least one configuration: prints REACH <n>/50.
// 2. In every reached state: every data-go names a catalog id, at least one
//    data-go exists, no [data-pending] exists, Geist and Geist Mono loaded, no
//    console error / page error / failed request, and no rendered text, title
//    or aria-label matches the Chrome-reserved shortcut regex.
// 3. Variants of pane.page: in-pane tab strip, Stage tabs, narrow width (and
//    design.palette narrow) without horizontal overflow, dark theme.
// 4. Screenshots: every reached state to .tmp/design/browser/screenshots/all/
//    and the 19 curated files to docs/design/browser/screenshots/.
// Prints a table and one PASS/FAIL line per check; exits 1 on any FAIL.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch } from './launch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const mockup = path.resolve(here, '..');
const workspace = path.resolve(mockup, '../../..');
const indexUrl = pathToFileURL(path.join(mockup, 'index.html')).href;
const curatedDir = path.join(mockup, 'screenshots');
const allDir = path.join(workspace, '.tmp/design/browser/screenshots/all');
fs.mkdirSync(curatedDir, { recursive: true });
fs.mkdirSync(allDir, { recursive: true });

const CONFIGS = [
  { name: 'default', hash: '' },
  { name: 'engine=missing', hash: 'engine=missing' },
  { name: 'os=mac', hash: 'os=mac' },
  { name: 'os=win', hash: 'os=win' },
];
const SHORTCUT = /\bCtrl\+(Shift\+)?[TWN]\b|(?<!Ctrl\+)\bAlt\+[1-9]\b|\bCtrl\+[1-9]\b|⌘⇧?[TWN]\b/;
const CURATED = [
  ['entry-conversation', 's=entry.conversation'],
  ['entry-project-home', 's=entry.project-home'],
  ['pane-newtab', 's=pane.newtab'],
  ['pane-page-inpane', 's=pane.page&tabs=inpane'],
  ['pane-page-stage', 's=pane.page&tabs=stage'],
  ['pane-page-narrow', 's=pane.page&width=narrow'],
  ['pane-agent-control', 's=pane.agent-control'],
  ['design-selected', 's=design.selected'],
  ['design-style', 's=design.style'],
  ['design-draw', 's=design.draw'],
  ['design-tray', 's=design.tray'],
  ['send-popover', 's=send.popover'],
  ['send-composer-chip', 's=send.composer-chip'],
  ['profiles-menu', 's=profiles.menu'],
  ['import-source-linux', 's=import.source&os=linux'],
  ['import-done', 's=import.done'],
  ['settings-profiles', 's=settings.profiles'],
  ['pane-page-dark', 's=pane.page&theme=dark'],
  ['design-tray-dark', 's=design.tray&theme=dark'],
];

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
}

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const page = await context.newPage();
let problems = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') problems.push(`console error: ${msg.text().slice(0, 200)}`);
});
page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
page.on('requestfailed', (req) => problems.push(`failed request: ${req.url().slice(0, 120)}`));

// A fresh document every time: a hash-only goto would keep the page's state.
async function load(hash) {
  await page.goto('about:blank');
  await page.goto(`${indexUrl}#${hash}`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
}

async function current() {
  return page.evaluate(() => window.Mock.state.s);
}

// The page-side test for "a user could click this": not disabled, has a box,
// and after scrolling it into view the topmost element at its center belongs
// to it (no scrim, popover or sibling covers it). Hidden and covered links
// never prove reachability.
const HIT_POINT = `(el) => {
  if (el.disabled || el.closest('[aria-disabled="true"]')) return null;
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
  const top = document.elementFromPoint(x, y);
  return top && top.closest('[data-go]') === el ? { x, y } : null;
}`;

// Clicks the first actionable [data-go="id"] with a real pointer click.
async function clickGo(id) {
  const point = await page.evaluate(
    ([target, hit]) => {
      const hitPoint = eval(hit);
      for (const el of document.querySelectorAll(`[data-go="${target}"]`)) {
        const p = hitPoint(el);
        if (p) return p;
      }
      return null;
    },
    [id, HIT_POINT]
  );
  if (!point) return false;
  await page.mouse.click(point.x, point.y);
  return true;
}

// Destinations of the links a user can click in the current state.
async function actionableGos() {
  return page.evaluate((hit) => {
    const hitPoint = eval(hit);
    const out = new Set();
    for (const el of document.querySelectorAll('[data-go]')) {
      const id = el.getAttribute('data-go');
      if (!out.has(id) && hitPoint(el)) out.add(id);
    }
    return Array.from(out);
  }, HIT_POINT);
}

// Load the start state of a configuration and replay a click path.
async function replay(config, steps) {
  problems = [];
  await load(`s=entry.conversation${config.hash ? `&${config.hash}` : ''}`);
  for (const step of steps) {
    if (!(await clickGo(step))) return `no clickable [data-go="${step}"]`;
    if ((await current()) !== step) return `clicking ${step} showed ${await current()}`;
  }
  await page.evaluate(() => document.fonts.ready);
  return null;
}

async function inspect() {
  return page.evaluate((src) => {
    const re = new RegExp(src);
    const gos = Array.from(document.querySelectorAll('[data-go]')).map((n) => n.getAttribute('data-go'));
    const attrs = Array.from(document.querySelectorAll('[title], [aria-label]'))
      .map((n) => `${n.getAttribute('title') || ''} ${n.getAttribute('aria-label') || ''}`)
      .join(' ');
    const text = `${document.body.innerText} ${attrs}`;
    const hit = text.match(re);
    return {
      gos: Array.from(new Set(gos)),
      unknown: gos.filter((g) => !window.Mock.catalog[g]),
      pending: document.querySelectorAll('[data-pending]').length,
      // check() alone passes when no face of that name exists, so also
      // require a loaded FontFace for each family.
      fonts: ['Geist Variable', 'Geist Mono Variable'].every(
        (family) =>
          document.fonts.check(`500 13px "${family}"`) &&
          Array.from(document.fonts).some((f) => f.family.replace(/["']/g, '') === family && f.status === 'loaded')
      ),
      shortcut: hit ? hit[0] : null,
    };
  }, SHORTCUT.source);
}

let catalog;
try {
  await load('s=entry.conversation');
  catalog = await page.evaluate(() => window.Mock.STATE_CATALOG.map((r) => r.id));

  // ─── 1–2. Crawl and per-state checks ────────────────────────────────
  const reached = new Map(); // id -> { config, steps }
  const stateFailures = [];
  for (const config of CONFIGS) {
    const seen = new Set(['entry.conversation']);
    const queue = [[]];
    while (queue.length) {
      const steps = queue.shift();
      const id = steps.length ? steps[steps.length - 1] : 'entry.conversation';
      const err = await replay(config, steps);
      if (err) {
        stateFailures.push(`${config.name} ${id}: ${err}`);
        continue;
      }
      const info = await inspect();
      const where = `${config.name} ${id}`;
      if (info.unknown.length) stateFailures.push(`${where}: unknown data-go ${info.unknown.join(', ')}`);
      if (!info.gos.length) stateFailures.push(`${where}: no data-go link`);
      if (info.pending) stateFailures.push(`${where}: ${info.pending} [data-pending] element(s)`);
      if (!info.fonts) stateFailures.push(`${where}: Geist or Geist Mono not loaded`);
      if (info.shortcut) stateFailures.push(`${where}: reserved shortcut "${info.shortcut}"`);
      for (const p of problems) stateFailures.push(`${where}: ${p}`);
      if (!reached.has(id)) {
        reached.set(id, { config: config.name, steps });
        await page.screenshot({ path: path.join(allDir, `${id}.png`), animations: 'disabled' });
      }
      for (const next of await actionableGos()) {
        if (seen.has(next) || !catalog.includes(next)) continue;
        seen.add(next);
        queue.push(steps.concat(next));
      }
    }
  }
  const missing = catalog.filter((id) => !reached.has(id));
  console.log(`REACH ${reached.size}/${catalog.length}`);
  check('reach: every catalog state reached by clicks', missing.length === 0, missing.length ? `not reached: ${missing.join(', ')}` : '');
  check('state checks: links, pending, fonts, errors, shortcuts', stateFailures.length === 0, stateFailures.slice(0, 20).join('\n  '));

  console.log('');
  console.log('state                      path  config          screenshot');
  for (const id of catalog) {
    const r = reached.get(id);
    const shot = r ? path.relative(workspace, path.join(allDir, `${id}.png`)) : '-';
    console.log(`${id.padEnd(26)} ${String(r ? r.steps.length : '-').padStart(4)}  ${(r ? r.config : '-').padEnd(15)} ${shot}`);
  }
  console.log('');

  // ─── 3. Variants ────────────────────────────────────────────────────
  problems = [];
  await load('s=pane.page&tabs=inpane');
  const inpane = await page.evaluate(() => {
    const strip = document.querySelector('.browser-tabstrip');
    return strip ? strip.querySelectorAll('.browser-tab').length : -1;
  });
  check('variant tabs=inpane: .browser-tabstrip with 3 tabs', inpane === 3, `found ${inpane}`);

  await load('s=pane.page&tabs=stage');
  const stage = await page.evaluate(() => ({
    strip: Boolean(document.querySelector('.browser-tabstrip')),
    globeTabs: document.querySelectorAll('.panebar .panetab .icon-globe').length,
  }));
  check('variant tabs=stage: no tab strip, 3 browser tabs in the Stage pane bar', !stage.strip && stage.globeTabs === 3, JSON.stringify(stage));

  for (const id of ['pane.page', 'design.palette']) {
    await load(`s=${id}&width=narrow`);
    const fit = await page.evaluate(() => {
      const pane = document.querySelector('.browser-pane');
      return pane ? [pane.scrollWidth, pane.clientWidth] : null;
    });
    check(`variant width=narrow: ${id} has no horizontal overflow`, Boolean(fit) && fit[0] <= fit[1], JSON.stringify(fit));
  }

  await load('s=pane.page&theme=dark');
  const dark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
  check('variant theme=dark: <html> has class dark', dark, '');
  check('variants: no console error, page error or failed request', problems.length === 0, problems.join('\n  '));

  // ─── 4. Curated screenshots ─────────────────────────────────────────
  problems = [];
  for (const [name, hash] of CURATED) {
    await load(hash);
    await page.screenshot({ path: path.join(curatedDir, `${name}.png`), animations: 'disabled' });
  }
  check('curated screenshots: no console error, page error or failed request', problems.length === 0, problems.join('\n  '));
  const expected = CURATED.map(([name]) => `${name}.png`).sort();
  const actual = fs.readdirSync(curatedDir).filter((f) => !f.startsWith('.')).sort();
  check('curated screenshots: exactly the 19 files of WI-12 step 6', JSON.stringify(actual) === JSON.stringify(expected), `found: ${actual.join(', ')}`);
  const noShot = Array.from(reached.keys()).filter((id) => !fs.existsSync(path.join(allDir, `${id}.png`)));
  check('all-state screenshots: one PNG per reached state', noShot.length === 0, `missing: ${noShot.join(', ')}`);
} finally {
  await browser.close();
}

let failed = 0;
for (const c of checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}`);
  if (!c.ok) {
    failed += 1;
    if (c.detail) console.log(`  ${c.detail}`);
  }
}
console.log(`curated: ${path.relative(workspace, curatedDir)}/ · all states: ${path.relative(workspace, allDir)}/`);
process.exit(failed ? 1 : 0);
