// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/Manager.ts @ 0ac6e29b50
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/element-grab/browser-grab-screenshot.ts @ 7ea5734d99f
//
// PAN-6040 (browser P4, WI-14): Design Mode's host screenshots (FR-8, FR-11, D-5, NFR-3).
// `cropSelection` crops a PNG of the selection's union, padded by 20 px and clamped to the
// viewport, with the overlay's outlines, labels and region boxes visible and the hover outline
// hidden; `captureViewport` takes Draw's frozen frame with every overlay mark hidden. Crops are
// only ever of overlay selection ids, never of a rect a client sends (Orca's clean-capture rule).
// From t3code: `normalizeCaptureRect`, the out-of-view rule of `cropAnnotationScreenshot` (a union
// with no pixels in the viewport has no screenshot) and `capturePageWithRetry` (3 attempts, 1 s
// apart). From Orca: the padded, viewport-clamped selection crop. Adaptations: Chromium's
// `Page.captureScreenshot` with a `clip` replaces Electron's capturePage + crop; a PNG over 2 MiB
// is retaken at smaller scales, never re-encoded as JPEG.
import type { BrowserDesignRect } from '@overdeck/contracts';
import { Schema } from 'effect';

import type { ServerTab } from '../host-types.js';
import { callOverlay } from './design-session.js';

export const CROP_PADDING_PX = 20;
export const CAPTURE_ATTEMPTS = 3;
export const CAPTURE_RETRY_MS = 1_000;
export const SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;
/** Retake scales for a crop over SCREENSHOT_MAX_BYTES (D-12's ladder after 1). */
export const SCREENSHOT_DOWNSCALE_STEPS = [0.85, 0.7, 0.55, 0.4, 0.3] as const;
/**
 * CP-E: `Page.captureScreenshot`'s `clip` is in document coordinates, so the viewport rect the
 * overlay reports is offset by the scroll position (Playwright's Chromium screenshotter does the
 * same). screenshot.slow.test.ts proves it on a scrolled page.
 */
export const CLIP_IN_DOCUMENT_COORDINATES = true;

export interface DesignScreenshot {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

/** No capture succeeded, or none fitted the byte budget; the note keeps `screenshotFailed`. */
export class DesignScreenshotError extends Schema.TaggedErrorClass<DesignScreenshotError>()('DesignScreenshotError', {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export const normalizeCaptureRect = (value: unknown): BrowserDesignRect | null => {
  if (typeof value !== 'object' || value === null) return null;
  const rect = value as Record<string, unknown>;
  const x = rect['x'];
  const y = rect['y'];
  const width = rect['width'];
  const height = rect['height'];
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
};

/** The rect padded by CROP_PADDING_PX and clamped to the viewport; null when none of it is visible. */
export function selectionCropRect(
  union: BrowserDesignRect,
  viewport: { readonly width: number; readonly height: number },
): BrowserDesignRect | null {
  const left = Math.max(0, union.x - CROP_PADDING_PX);
  const top = Math.max(0, union.y - CROP_PADDING_PX);
  const right = Math.min(viewport.width, union.x + union.width + CROP_PADDING_PX);
  const bottom = Math.min(viewport.height, union.y + union.height + CROP_PADDING_PX);
  // A target scrolled out of view has no pixels in this capture; a clamped edge strip is not it.
  if (union.x + union.width <= 0 || union.y + union.height <= 0 || union.x >= viewport.width || union.y >= viewport.height) {
    return null;
  }
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Width and height from a PNG's IHDR chunk. */
export function pngSize(png: Buffer): { readonly width: number; readonly height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface LayoutMetrics {
  readonly width: number;
  readonly height: number;
  readonly scrollX: number;
  readonly scrollY: number;
}

async function layoutMetrics(tab: ServerTab): Promise<LayoutMetrics> {
  const metrics = await tab.cdp.send('Page.getLayoutMetrics');
  const visual = metrics.cssVisualViewport;
  return { width: visual.clientWidth, height: visual.clientHeight, scrollX: visual.pageX, scrollY: visual.pageY };
}

/** One PNG capture, retried CAPTURE_ATTEMPTS times CAPTURE_RETRY_MS apart (t3code). */
async function captureWithRetry(
  tab: ServerTab,
  clip: (BrowserDesignRect & { readonly scale: number }) | null,
): Promise<Buffer> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= CAPTURE_ATTEMPTS; attempt += 1) {
    try {
      const { data } = await tab.cdp.send('Page.captureScreenshot', {
        format: 'png',
        ...(clip ? { clip } : {}),
      });
      return Buffer.from(data, 'base64');
    } catch (error) {
      lastError = error;
      if (attempt < CAPTURE_ATTEMPTS) await sleep(CAPTURE_RETRY_MS);
    }
  }
  throw new DesignScreenshotError({
    detail: `The screenshot failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  });
}

const toScreenshot = (png: Buffer): DesignScreenshot => ({ png, ...pngSize(png), bytes: png.length });

/**
 * A PNG of these elements and regions, padded and clamped to the viewport; null when none of
 * them is inside it. Throws DesignScreenshotError when every attempt or every scale failed.
 */
export async function cropSelection(
  tab: ServerTab,
  ids: ReadonlyArray<string>,
  regionIds: ReadonlyArray<string> = [],
): Promise<DesignScreenshot | null> {
  const union = normalizeCaptureRect(await callOverlay(tab, 'unionRect', ids, regionIds));
  if (!union) return null;
  const metrics = await layoutMetrics(tab);
  const crop = selectionCropRect(union, metrics);
  if (!crop) return null;
  const clip = CLIP_IN_DOCUMENT_COORDINATES ? { ...crop, x: crop.x + metrics.scrollX, y: crop.y + metrics.scrollY } : crop;
  await callOverlay(tab, 'prepareCapture', 'note');
  try {
    for (const scale of [1, ...SCREENSHOT_DOWNSCALE_STEPS]) {
      const png = await captureWithRetry(tab, { ...clip, scale });
      if (png.length <= SCREENSHOT_MAX_BYTES) return toScreenshot(png);
    }
    throw new DesignScreenshotError({ detail: 'The screenshot stayed over 2 MiB at every scale.' });
  } finally {
    await callOverlay(tab, 'endCapture').catch(() => undefined);
  }
}

/** Draw's frozen frame: the whole viewport with every overlay mark hidden (D-5). No size limit. */
export async function captureViewport(tab: ServerTab): Promise<DesignScreenshot> {
  await callOverlay(tab, 'prepareCapture', 'clean');
  try {
    return toScreenshot(await captureWithRetry(tab, null));
  } finally {
    await callOverlay(tab, 'endCapture').catch(() => undefined);
  }
}
