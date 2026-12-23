// Exercise the packed CLI in a new project with no dependencies installed.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdtemp, copyFile, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '../../..');
const scratch = join(root, '.tmp');
await mkdir(scratch, { recursive: true });
// Outside the repository, so no import can resolve from its node_modules.
const cwd = await mkdtemp(join(tmpdir(), 'xbrief-test-'));
await writeFile(join(cwd, 'package.json'), JSON.stringify({ private: true }));
const fixture =
  '.pan/specs/2026-12-05-PAN-6039-browser-p3-browser-chrome-tabs-omnibox-history-navigation-find-zoom-viewport-menus-downloads-pip.xbrief.json';
const input = 'Browser plan.xbrief.json';
const pkg = resolve(import.meta.dirname, '..');
const { stdout } = await exec('npm', ['pack', pkg, '--json'], { cwd });
await exec(
  'npm',
  [
    'install',
    '--prefix',
    cwd,
    '--offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    JSON.parse(stdout)[0].filename,
  ],
  { cwd },
);
const browser = await chromium.launch();
try {
  for (const mode of ['view', 'edit']) {
    await copyFile(join(root, fixture), join(cwd, input));
    const source = await readFile(join(cwd, input), 'utf8');
    const child = spawn(
      process.execPath,
      [join(cwd, 'node_modules/@overdeck/xbrief/bin/xbrief.mjs'), mode, input, '--no-open'],
      { cwd, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = once(child, 'close');
    try {
      const lines = createInterface({ input: child.stdout });
      const url = await Promise.race([
        once(lines, 'line').then(([s]) => s),
        once(child, 'exit').then(() => {
          throw Error('Failed to start');
        }),
      ]);
      const p = await browser.newPage({ viewport: { width: 1440, height: 945 } });
      const errors = [];
      p.setDefaultTimeout(5000);
      p.on('pageerror', (err) => {
        console.error(err);
        errors.push(err.message);
      });
      p.on('request', (r) => {
        if (!r.url().startsWith(url) && !r.url().startsWith('blob:')) errors.push(r.url());
      });
      await p.goto(url);
      const button = (name) => p.getByRole('button', { name, exact: typeof name === 'string' }).first();
      const click = (name) => button(name).click();
      await p
        .locator('.item strong')
        .filter({ hasText: /^tab-strip$/ })
        .click();
      assert.equal(await p.locator('.branch').count(), 8);
      await p
        .locator('.item strong')
        .filter({ hasText: /^find-bar$/ })
        .click();
      await p.evaluate(() => document.fonts.ready);
      await p.screenshot({ path: join(scratch, 'xbrief-' + mode + '.png') });
      await click(/^Dependency map/);
      await p.locator('[data-node-id=find-bar]').click();
      assert.equal(await p.locator('.criterion').count(), 4);
      if (mode === 'view') {
        assert.equal(await button('Edit item').count(), 0);
        await click(/^Document source/);
        assert.equal(await p.locator('dialog textarea').isEditable(), false);
        await click('Done');
        assert.equal((await fetch(url + 'document', { method: 'PUT', body: '{}' })).status, 405);
        assert.equal(await readFile(join(cwd, input), 'utf8'), source);
      } else {
        const edit = async (title) => {
          await click('Edit criterion 2');
          await p.getByLabel('Title', { exact: true }).first().fill(title);
          await click('Apply changes');
          await click('Review & save');
          await p.locator('.change').first().waitFor();
          await click('Save to file');
        };
        await edit('Changed');
        await p.locator('dialog').waitFor({ state: 'detached' });
        const updated = JSON.parse(source);
        updated.plan.items[26].items[1].title = 'Changed';
        assert.deepEqual(JSON.parse(await readFile(join(cwd, input), 'utf8')), updated);
        await writeFile(join(cwd, input), source);
        await edit('Conflicting edit');
        await p.getByText(/changed on disk/).waitFor();
        assert.equal(await readFile(join(cwd, input), 'utf8'), source);
        await click('Close');
        // A reload loads the file as it is now, and saves again.
        p.once('dialog', (d) => d.accept());
        await p.reload();
        await p
          .locator('.item strong')
          .filter({ hasText: /^find-bar$/ })
          .click();
        await edit('Saved after a reload');
        await p.locator('dialog').waitFor({ state: 'detached' });
        updated.plan.items[26].items[1].title = 'Saved after a reload';
        assert.deepEqual(JSON.parse(await readFile(join(cwd, input), 'utf8')), updated);
        await writeFile(join(cwd, input), source);
        await p.setViewportSize({ width: 390, height: 840 });
        assert.equal(await p.locator('header').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
        await p.screenshot({ path: join(scratch, 'xbrief-phone.png') });
        await click('Show outline');
        await p.getByRole('searchbox').fill('find-bar.ac1');
        assert.equal(await p.locator('.item').count(), 1);
        await click('Close outline');
        p.once('dialog', (d) => d.accept());
        await p
          .locator('input[type=file]')
          .setInputFiles(join(root, 'docs/design/mockups/xbrief/source/all.xbrief.json'));
        await p.getByRole('heading', { name: 'Offline reading' }).waitFor();
        await click('Show outline');
        await p.locator('.item').first().click();
        await click('Edit item');
        await p.getByLabel('Title', { exact: true }).first().fill('Edited copy');
        await click('Apply changes');
        await click('Review edits');
        assert.equal(await button('Save to file').count(), 0);
        assert.equal(await readFile(join(cwd, input), 'utf8'), source);
      }
      assert.deepEqual(errors, []);
      console.log('Passed', mode);
      await p.close();
    } finally {
      child.kill();
      await exited;
    }
  }
} finally {
  await browser.close();
  await rm(cwd, { recursive: true, force: true });
}
