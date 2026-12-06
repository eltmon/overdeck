/**
 * Design Mode crops against real Chromium (PAN-6040, WI-14, checkpoint CP-E). Run after
 * `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/screenshot.slow.test.ts
 *
 * CP-E: whether `Page.captureScreenshot`'s `clip` takes viewport or document coordinates. The page
 * is scrolled 600 px and a red box sits at viewport y 100 on a white page. screenshot.ts adds the
 * scroll offset (CLIP_IN_DOCUMENT_COORDINATES); if that were wrong, the crop would be white.
 */
import type { Browser, CDPSession, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { DESIGN_WORLD, inactiveDesignState } from '../design/design-session.js';
import { OVERLAY_SOURCE } from '../design/overlay.generated.js';
import { CROP_PADDING_PX, cropSelection } from '../design/screenshot.js';
import { defaultEngineDeps, resolveEngine } from '../engine.js';
import type { ServerTab } from '../host-types.js';

const PAGE =
  '<!doctype html><style>body{margin:0;background:#fff;height:3000px}</style>' +
  '<div id="box" style="position:absolute;left:100px;top:700px;width:200px;height:40px;background:rgb(255,0,0)"></div>';

describe('Design Mode crops against real Chromium (PAN-6040 CP-E)', () => {
  let browser: Browser;
  let page: Page;
  let cdp: CDPSession;
  let contextId: number;

  const overlay = async (expression: string) =>
    (await cdp.send('Runtime.evaluate', { expression: `globalThis.__overdeckDesignOverlay.${expression}`, contextId, returnByValue: true, awaitPromise: true })).result.value;

  beforeAll(async () => {
    const engine = await resolveEngine(defaultEngineDeps(DEFAULT_NORMALIZED_BROWSER));
    if (!engine.ok) throw new Error(`browser engine unavailable: ${engine.message}`);
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath: engine.executablePath, headless: true });
    page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
    await page.setContent(PAGE);
    await page.evaluate(() => window.scrollTo(0, 600));
    cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    ({ executionContextId: contextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: DESIGN_WORLD }));
    await cdp.send('Runtime.evaluate', { expression: OVERLAY_SOURCE, contextId });
    await overlay(`start(${JSON.stringify({ tool: 'select', theme: { ring: '#2563eb', ringForeground: '#fff', labelFont: 'monospace' } })})`);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  it('crops the box at viewport y 100 on a page scrolled 600 px', async () => {
    // A trusted pointer move hovers the box, which gives it an overlay id.
    await page.mouse.move(200, 120);
    let id: string | undefined;
    for (let attempt = 0; attempt < 50 && !id; attempt += 1) {
      const batch = (await overlay('drain()')) as { state: { hover: { id: string } | null } | null };
      id = batch.state?.hover?.id;
      if (!id) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(id).toBeDefined();

    const tab = {
      cdp,
      design: { active: true, tool: 'select', theme: { ring: '#000', ringForeground: '#fff', labelFont: 'mono' }, contextId, state: inactiveDesignState({ active: true }), graceTimer: null },
    } as unknown as ServerTab;
    const shot = await cropSelection(tab, [id!]);
    expect(shot).not.toBeNull();
    expect(shot).toMatchObject({ width: 200 + CROP_PADDING_PX * 2, height: 40 + CROP_PADDING_PX * 2 });

    // Decode the PNG in the page and read its centre pixel.
    const centre = await page.evaluate(async (dataUrl) => {
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      return Array.from(ctx.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1).data);
    }, `data:image/png;base64,${shot!.png.toString('base64')}`);
    console.log(`[CP-E] crop ${shot!.width}x${shot!.height}, centre rgba(${centre.join(', ')})`);
    expect(centre.slice(0, 3)).toEqual([255, 0, 0]);
  }, 60_000);
});
