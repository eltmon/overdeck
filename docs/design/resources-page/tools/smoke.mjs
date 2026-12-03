// Smoke check for the PAN-5857 Resources page mockup.
//   node docs/design/resources-page/tools/smoke.mjs [--section <slot>]
// Opens index.html from file:// for each fixture in a fresh headless Chromium
// (no persistent profile) and fails on any console error, page error or
// failed request. Also checks that Geist and Geist Mono load, that the seven
// sections are in FR-2 order and that the control bar drives the hash. With
// --section <slot>, it also fails while that slot is empty or still shows
// "Section pending" (a slot whose section is hidden for a fixture passes).
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const indexUrl = pathToFileURL(path.resolve(here, '..', 'index.html')).href;
const FIXTURES = ['many-panes', 'disk-full', 'empty'];
const ORDER = ['attention', 'paying', 'capacity', 'held', 'disk', 'system', 'machines'];
const SLOTS = ['attention', 'paying', 'capacity-vitals', 'capacity-history', 'held-issues', 'held-groups', 'disk', 'system', 'machines'];

const args = process.argv.slice(2);
const sectionIdx = args.indexOf('--section');
const section = sectionIdx >= 0 ? args[sectionIdx + 1] : null;
if (sectionIdx >= 0 && !SLOTS.includes(section)) {
  console.error(`--section must be one of: ${SLOTS.join(', ')}`);
  process.exit(2);
}

const failures = [];
const browser = await chromium.launch();
try {
  for (const fixture of FIXTURES) {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const page = await context.newPage();
    const problems = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') problems.push(`console error: ${msg.text()}`);
    });
    page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
    page.on('requestfailed', (req) => problems.push(`failed request: ${req.url().slice(0, 120)} (${req.failure()?.errorText})`));

    await page.goto(`${indexUrl}#fixture=${fixture}&theme=light&prov=1&machines=strip`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);

    const fonts = await page.evaluate(() => [
      document.fonts.check('500 13px "Geist Variable"'),
      document.fonts.check('500 13px "Geist Mono Variable"'),
    ]);
    if (!fonts[0] || !fonts[1]) problems.push(`fonts not loaded: Geist ${fonts[0]}, Geist Mono ${fonts[1]}`);

    const order = await page.evaluate(() => Array.from(document.querySelectorAll('main > section.page-section')).map((s) => s.id));
    if (order.join(',') !== ORDER.join(',')) problems.push(`section order is ${order.join(',')}, expected ${ORDER.join(',')}`);

    const shown = await page.evaluate(() => window.Mock && window.Mock.state.fixture);
    if (shown !== fixture) problems.push(`Mock.state.fixture is ${shown}, expected ${fixture}`);

    if (section) {
      const slot = await page.evaluate((name) => {
        const el = document.querySelector(`[data-slot="${name}"]`);
        if (!el) return { missing: true };
        const host = el.closest('section');
        return {
          hidden: Boolean(host && host.hidden),
          pending: Boolean(el.querySelector('.slot-pending')),
          empty: el.children.length === 0 && el.textContent.trim() === '',
          text: el.textContent.trim().slice(0, 80),
        };
      }, section);
      if (slot.missing) problems.push(`slot ${section} is missing`);
      else if (!slot.hidden && slot.pending) problems.push(`slot ${section} still shows: ${slot.text}`);
      else if (!slot.hidden && slot.empty) problems.push(`slot ${section} is empty`);
    }

    if (fixture === FIXTURES[0]) {
      await page.click('.mock-seg[data-control="theme"][data-value="dark"]');
      await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
      const hash = await page.evaluate(() => location.hash);
      if (!hash.includes('theme=dark')) problems.push(`theme control did not write the hash: ${hash}`);
      await page.click('.mock-seg[data-control="fixture"][data-value="empty"]');
      await page.waitForFunction(() => window.Mock.state.fixture === 'empty');
    }

    const label = section ? ` --section ${section}` : '';
    if (problems.length) {
      failures.push(...problems.map((p) => `${fixture}: ${p}`));
      console.log(`FAIL ${fixture}${label}: ${problems.length} problem(s)`);
    } else {
      console.log(`PASS ${fixture}${label}`);
    }
    await context.close();
  }
} finally {
  await browser.close();
}

if (failures.length) {
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
