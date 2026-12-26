// playwright-ci: exclude local before/after pixels for PAN-7134
/**
 * PAN-7134 NFR-1: Ledger and Broadsheet draw the same pixels before and after the Blueprint theme.
 * Local only, because font rendering differs by machine. `npm run build` first, in each checkout.
 *
 *   PAN_7134_SHOTS=<dir>                         one PNG per page, theme and mode
 *   PAN_7134_BEFORE=<dir> PAN_7134_AFTER=<dir>   the differing pixels of each pair
 */
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { setLook, startLookDashboard, THEME_PAGES, withLookPage } from '../fixtures/theme-pages.js';

const { PAN_7134_SHOTS: SHOTS, PAN_7134_BEFORE: BEFORE, PAN_7134_AFTER: AFTER } = process.env;

if (SHOTS) {
  test('captures every page in Ledger and Broadsheet', async ({ browser }) => {
    test.setTimeout(600_000);
    mkdirSync(SHOTS, { recursive: true });
    const dashboard = await startLookDashboard();
    try {
      for (const themePage of THEME_PAGES) {
        await withLookPage(browser, dashboard.baseUrl, themePage, 'light', async (page) => {
          for (const theme of ['ledger', 'broadsheet']) {
            for (const mode of ['light', 'dark']) {
              await setLook(page, theme, mode === 'dark');
              const path = join(SHOTS, `${themePage.id}-${theme}-${mode}.png`);
              // Late reads still move rows: keep the first picture that repeats.
              let last = await page.screenshot();
              await expect.poll(async () => {
                const now = await page.screenshot({ path });
                const same = now.equals(last);
                last = now;
                return same;
              }, { intervals: [500], timeout: 20_000 }).toBe(true);
            }
          }
        });
      }
    } finally {
      await dashboard.stop();
    }
  });
}

if (BEFORE && AFTER) {
  test('compares two captures', async ({ page }) => {
    test.setTimeout(300_000);
    const names = readdirSync(BEFORE).filter((name) => name.endsWith('.png')).sort();
    expect(readdirSync(AFTER).filter((name) => name.endsWith('.png')).sort(), 'both folders hold the same pictures').toEqual(names);
    expect(names.length).toBeGreaterThan(0);
    const changed: string[] = [];
    for (const name of names) {
      const count = await page.evaluate(async (sources) => {
        const [before, after] = await Promise.all(sources.map(async (source) => {
          const image = new Image();
          image.src = `data:image/png;base64,${source}`;
          await image.decode();
          const context = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height }).getContext('2d')!;
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, image.width, image.height);
        }));
        if (before!.width !== after!.width || before!.height !== after!.height) return Math.max(before!.data.length, after!.data.length) / 4;
        const [a, b] = [new Uint32Array(before!.data.buffer), new Uint32Array(after!.data.buffer)];
        return a.reduce((total, pixel, i) => total + (pixel === b[i] ? 0 : 1), 0);
      }, [BEFORE, AFTER].map((dir) => readFileSync(join(dir, name)).toString('base64')));
      console.log(`${name}: ${count} differing pixels`);
      if (count > 0) changed.push(`${name}: ${count}`);
    }
    expect(changed).toEqual([]);
  });
}
