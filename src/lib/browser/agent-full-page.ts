// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cdp/commands/cdp-full-page-screenshot.ts @ 708c6837453
//
// PAN-6043 (browser epic PAN-6035, pillar P7, PRD D-15, T3-31): `browser_screenshot fullPage`.
// Structure-only port: Orca's limits (`MAX_FULL_PAGE_EDGE_PX`, `MAX_FULL_PAGE_PIXELS`,
// `FULL_PAGE_TIMEOUT_MS`) and its shrink rule (the smallest of 1, edge/width, edge/height and
// sqrt(pixels/area)). Orca tiles and stitches because a webview guest draws only its pane;
// headless Chromium renders beyond the viewport, so one `Page.captureScreenshot` with
// `captureBeyondViewport` and a scaled clip replaces the tiles. The scale also keeps the image no
// wider than `MAX_SCREENSHOT_WIDTH`, like every other agent screenshot.
import type { CDPSession } from 'playwright-core';

import { BrowserAgentError } from './agent-refs.js';
import { MAX_SCREENSHOT_WIDTH } from './agent-snapshot.js';

/** Chromium's largest texture edge (Orca). */
export const MAX_FULL_PAGE_EDGE_PX = 16_384;
/** 32 megapixels (Orca). */
export const MAX_FULL_PAGE_PIXELS = 32 * 1024 * 1024;
/** Orca's full-page budget; under the 50 s cap on every agent call. */
export const FULL_PAGE_TIMEOUT_MS = 45_000;
/** server-browser-contexts.ts launches Chromium with --force-device-scale-factor=2. */
const RENDER_SCALE = 2;

export interface FullPageClip {
  readonly x: 0;
  readonly y: 0;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

/** The clip for a page of `width` × `height` CSS pixels; its image is `width·scale·2` × `height·scale·2`. */
export function planFullPageClip(width: number, height: number): FullPageClip {
  const w = Math.max(1, Math.ceil(width));
  const h = Math.max(1, Math.ceil(height));
  const imageWidth = w * RENDER_SCALE;
  const imageHeight = h * RENDER_SCALE;
  const scale = Math.min(
    1,
    MAX_FULL_PAGE_EDGE_PX / imageWidth,
    MAX_FULL_PAGE_EDGE_PX / imageHeight,
    Math.sqrt(MAX_FULL_PAGE_PIXELS / (imageWidth * imageHeight)),
    MAX_SCREENSHOT_WIDTH / imageWidth,
  );
  return { x: 0, y: 0, width: w, height: h, scale };
}

/** Captures the whole page in one call; base64 image data. */
export async function captureFullPage(
  cdp: Pick<CDPSession, 'send'>,
  options: { readonly format: 'png' | 'jpeg'; readonly quality?: number },
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capture = (async () => {
    const metrics = (await cdp.send('Page.getLayoutMetrics')) as { cssContentSize?: { width: number; height: number }; contentSize: { width: number; height: number } };
    const size = metrics.cssContentSize ?? metrics.contentSize;
    const shot = (await cdp.send('Page.captureScreenshot', {
      format: options.format,
      ...(options.format === 'jpeg' && options.quality !== undefined ? { quality: options.quality } : {}),
      captureBeyondViewport: true,
      clip: planFullPageClip(size.width, size.height),
    })) as { data: string };
    return shot.data;
  })();
  try {
    return await Promise.race([
      capture,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new BrowserAgentError('browser_timeout', `The full page did not render within ${FULL_PAGE_TIMEOUT_MS / 1000} s.`)),
          FULL_PAGE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
