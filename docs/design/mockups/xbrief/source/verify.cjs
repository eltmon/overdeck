const { chromium } = require('playwright'),
  assert = require('node:assert/strict'),
  fs = require('fs');
(async () => {
  const browser = await chromium.launch({});
  try {
    const p = await browser.newPage({ viewport: { width: 1440, height: 945 }, ignoreHTTPSErrors: true });
    p.setDefaultTimeout(3800);
    const errors = [];
    p.on('pageerror', (e) => {
      errors.push(e.message);
      console.log(e.message.slice(0, 160));
    });
    const btn = (name) => p.getByRole('button', { name, exact: typeof name === 'string' }).first(),
      click = (name) => btn(name).click();
    const shot = async (name) => {
      await p.evaluate(() => document.fonts.ready);
      assert(await p.evaluate(() => document.body.scrollWidth <= window.innerWidth));
    };
    const exp = async () => {
      const [f] = await Promise.all([p.waitForEvent('download'), click('Export copy')]);
      return JSON.parse(fs.readFileSync(await f.path()));
    };
    await p.goto(
      process.argv[2] || require('node:url').pathToFileURL(__dirname + '/../03-contextual.html').href,
    );
    await p.locator('.criterion').first().waitFor();
    const doc = require('../../../../../.pan/specs/2026-12-05-PAN-6039-browser-p3-browser-chrome-tabs-omnibox-history-navigation-find-zoom-viewport-menus-downloads-pip.xbrief.json');
    await shot('desktop');

    await p.setViewportSize({ width: 390, height: 840 });
    await shot('phone');
    await click('Show outline');
    await p.mouse.click(377, 100);
    await p.setViewportSize({ width: 1440, height: 945 });
    await click('Edit criterion 2');
    await shot('edit');
    await click('Cancel');
    await p.locator('summary').filter({ hasText: 'Verification' }).first().click();
    await p.locator('.fold').nth(1).scrollIntoViewIfNeeded();
    await shot('verify');
    await p.locator('.branch button').filter({ hasText: 'tab-find' }).first().click();
    assert.equal(await p.locator('h1').innerText(), doc.plan.items[10].title);
    await click('Plan overview');
    await click(/^Dependency map/);
    await p.locator('.diagram .focus').waitFor();
    await shot('map');
    assert.equal(await p.locator('[data-node-id]').count(), 45);
    await p.locator('[data-node-id=find-bar]').click();
    assert.equal(await p.locator('h1').innerText(), doc.plan.items[26].title);
    await p.getByLabel('Search work items').fill('find-bar.ac1');
    assert.equal(await p.locator('.item').count(), 1);
    await p.getByLabel('Search work items').fill('');
    assert.deepEqual(await exp(), doc);
    await click('Edit criterion 2');
    await p.getByLabel('Title', { exact: true }).first().fill('Changed criterion');
    await click('Preview diff');
    await click('Apply changes');
    const copy = structuredClone(doc);
    copy.plan.items[26].items[1].title = 'Changed criterion';
    assert.deepEqual(await exp(), copy);
    await click('Review edits');
    await click('Reset draft');
    await p.locator('input[type=file]').setInputFiles(__dirname + '/all.xbrief.json');
    await p.getByRole('heading', { name: 'Offline reading' }).first().waitFor();
    await p.locator('.item').first().click();
    await p.getByText('Schedule & location', { exact: true }).first().click();
    await click('Edit Schedule & location');
    await p.locator('dialog summary').filter({ hasText: 'Recurrence' }).click();
    await p
      .locator('dialog label')
      .filter({ hasText: 'Frequency' })
      .locator('select')
      .first()
      .selectOption('weekly');
    await click('Apply changes');
    const all = require('./all.xbrief.json');
    all.plan.items[0].recurrence.frequency = 'weekly';
    assert.deepEqual(await exp(), all);
    assert.equal(errors.length, 0);
    console.log(
      'PASS browser 45 nodes, search, navigation, no-op export, targeted criterion edit, reset, schedule recurrence and complete document comparison',
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
