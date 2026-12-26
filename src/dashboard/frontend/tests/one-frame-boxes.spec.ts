import { test, expect } from '@playwright/test';
import { boxesInOneFrame } from './fixtures/one-frame-boxes.js';

test('two boxes keep their distance while the page moves both every frame', async ({ page }) => {
  await page.setContent(`<div id="push"></div><div id="a" style="height:20px">a</div><div id="b" style="height:30px">b</div>
    <script>let h = 0; const step = () => { h += 7; document.getElementById('push').style.height = h + 'px'; requestAnimationFrame(step); }; step();</script>`);
  for (let i = 0; i < 20; i += 1) {
    const { a, b } = await boxesInOneFrame(page, { a: page.locator('#a'), b: page.locator('#b') });
    expect(b.y - a.y).toBe(20);
    expect([a.height, b.height]).toEqual([20, 30]);
  }
});
