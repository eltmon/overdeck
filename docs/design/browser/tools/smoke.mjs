// Smoke check for the PAN-6036 browser mockup.
//   node docs/design/browser/tools/smoke.mjs [--scene <scene>]
// Opens index.html from file:// once per STATE_CATALOG state (with the state's
// catalog variant) in a fresh 1600×1000 context of an isolated headless
// browser, and fails on any console error, page error or failed request, or
// when Geist or Geist Mono did not load. Without --scene every catalog state
// is opened and "State pending" placeholders are accepted. With --scene
// <scene>, only that scene's states are opened, and a state also fails when it
// shows a [data-pending] marker for a state of that scene (a pending base
// drawn from another scene does not count) or renders no [data-go] link.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch } from './launch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const indexUrl = pathToFileURL(path.resolve(here, '..', 'index.html')).href;

const args = process.argv.slice(2);
const sceneIdx = args.indexOf('--scene');
const scene = sceneIdx >= 0 ? args[sceneIdx + 1] : null;

const browser = await launch();
let failed = 0;
try {
  // Read the catalog from the page itself, so it is never duplicated here.
  const probe = await browser.newContext();
  const probePage = await probe.newPage();
  await probePage.goto(indexUrl, { waitUntil: 'load' });
  const catalog = await probePage.evaluate(() => window.Mock.STATE_CATALOG.map((r) => ({ id: r.id, scene: r.scene, variant: r.variant })));
  await probe.close();

  const scenes = [...new Set(catalog.map((r) => r.scene))];
  if (sceneIdx >= 0 && !scenes.includes(scene)) {
    console.error(`--scene must be one of: ${scenes.join(', ')}`);
    process.exit(2);
  }
  const sceneOf = Object.fromEntries(catalog.map((r) => [r.id, r.scene]));
  const rows = scene ? catalog.filter((r) => r.scene === scene) : catalog;

  for (const row of rows) {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const page = await context.newPage();
    const problems = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') problems.push(`console error: ${msg.text().slice(0, 300)}`);
    });
    page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
    page.on('requestfailed', (req) => problems.push(`failed request: ${req.url().slice(0, 120)} (${req.failure()?.errorText})`));

    const hash = `s=${row.id}${row.variant ? `&${row.variant}` : ''}`;
    await page.goto(`${indexUrl}#${hash}`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);

    const result = await page.evaluate(() => ({
      shown: window.Mock && window.Mock.state.s,
      // check() alone passes when no face of that name exists, so also
      // require a loaded FontFace for each family.
      fonts: ['Geist Variable', 'Geist Mono Variable'].map(
        (family) =>
          document.fonts.check(`500 13px "${family}"`) &&
          Array.from(document.fonts).some((f) => f.family.replace(/["']/g, '') === family && f.status === 'loaded')
      ),
      pending: Array.from(document.querySelectorAll('[data-pending]')).map((n) => n.getAttribute('data-pending')),
      links: document.querySelectorAll('[data-go]').length,
    }));
    if (result.shown !== row.id) problems.push(`Mock.state.s is ${result.shown}, expected ${row.id}`);
    if (!result.fonts[0] || !result.fonts[1]) problems.push(`fonts not loaded: Geist ${result.fonts[0]}, Geist Mono ${result.fonts[1]}`);
    if (scene) {
      const own = result.pending.filter((id) => sceneOf[id] === scene);
      if (own.length) problems.push(`still pending: ${own.join(', ')}`);
      if (result.links === 0) problems.push('renders no [data-go] link');
    }

    const note = result.pending.length && !scene ? ` (pending: ${result.pending.join(', ')})` : '';
    if (problems.length) {
      failed += 1;
      console.log(`FAIL ${row.id}`);
      for (const p of problems) console.log(`  ${p}`);
    } else {
      console.log(`PASS ${row.id}${note}`);
    }
    await context.close();
  }
  console.log(`${rows.length - failed}/${rows.length} states passed${scene ? ` (scene ${scene})` : ''}`);
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
