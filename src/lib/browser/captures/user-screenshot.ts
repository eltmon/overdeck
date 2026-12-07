/**
 * A person's screenshot of a tab (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-4, T3-25).
 *
 * Host-side: two animation frames run in the chrome world first (at most 1 s; a failure is
 * ignored), then `Page.captureScreenshot` takes a PNG at the page's device scale. While Design
 * Mode is active the clean design capture is used, so its overlay is not in the picture.
 * Retention runs before the file is written to the captures folder. Any viewer may take one.
 */
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BrowserCapture } from '@overdeck/contracts';

import { BrowserAgentError } from '../agent-refs.js';
import { captureViewport } from '../agent-snapshot.js';
import { evaluateInChromeWorld } from '../chrome-probe.js';
import { captureViewport as captureDesignViewport, type DesignScreenshot } from '../design/screenshot.js';
import { documentAddressOf, isDocumentUrl } from '../documents/document-grants.js';
import type { ServerTab } from '../host-types.js';
import { BrowserCaptureError, captureLabelForUrl, captureName, captureSiteLabel, pruneCaptures, writeCapture } from './capture-store.js';

/** How long the paint probe may take. */
export const SCREENSHOT_PAINT_MS = 1_000;
/** How long the capture may take before `capture_timeout`. */
export const SCREENSHOT_TIMEOUT_MS = 5_000;

const PAINT_SCRIPT = 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))';

export interface UserScreenshotDeps {
  readonly home: string;
  readonly now: () => number;
  readonly retentionDays: number;
  /** Injectable for tests; default the P6 viewport capture (base64 PNG). */
  readonly captureViewport?: (cdp: ServerTab['cdp'], options: { readonly format: 'png'; readonly timeoutMs: number }) => Promise<string>;
  /** Injectable for tests; default P4's clean Design Mode capture. */
  readonly captureDesignViewport?: (tab: ServerTab) => Promise<DesignScreenshot>;
  /** Injectable for tests; default two animation frames in the chrome world. */
  readonly paint?: (tab: ServerTab) => Promise<unknown>;
}

/** The capture-name label of the page: the host, or a document's file name without its extension. */
export function screenshotLabel(url: string): string {
  if (!isDocumentUrl(url)) return captureLabelForUrl(url);
  const address = documentAddressOf(url);
  if (address === null) return 'page';
  const name = basename(fileURLToPath(address));
  return captureSiteLabel(name.slice(0, name.length - extname(name).length));
}

const settleWithin = async <A>(work: Promise<A>, ms: number, onTimeout: () => A): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<A>((resolve) => (timer = setTimeout(() => resolve(onTimeout()), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

const TIMED_OUT = Symbol('timed out');

/** Takes a PNG of the tab and saves it in the captures folder. */
export async function takeUserScreenshot(tab: ServerTab, deps: UserScreenshotDeps): Promise<BrowserCapture> {
  if (tab.closing || tab.page.isClosed()) throw BrowserCaptureError.of('tab_not_live');
  const paint = deps.paint ?? ((live: ServerTab) => evaluateInChromeWorld(live, PAINT_SCRIPT, { awaitPromise: true }));
  await settleWithin(
    paint(tab).catch(() => undefined),
    SCREENSHOT_PAINT_MS,
    () => undefined,
  );

  const url = tab.page.url();
  // A document page records its file address, not its grant URL.
  const pageUrl = isDocumentUrl(url) ? documentAddressOf(url) : url;
  const capture = tab.design?.active
    ? (deps.captureDesignViewport ?? captureDesignViewport)(tab).then((shot) => shot.png)
    : (deps.captureViewport ?? captureViewport)(tab.cdp, { format: 'png', timeoutMs: SCREENSHOT_TIMEOUT_MS }).then((data) =>
        Buffer.from(data, 'base64'),
      );
  let png: Buffer | typeof TIMED_OUT;
  try {
    png = await settleWithin<Buffer | typeof TIMED_OUT>(capture, SCREENSHOT_TIMEOUT_MS, () => TIMED_OUT);
  } catch (error) {
    if (error instanceof BrowserAgentError && error.code === 'browser_timeout') throw BrowserCaptureError.of('capture_timeout');
    throw BrowserCaptureError.of('capture_failed', { reason: error instanceof Error ? error.message : String(error) });
  }
  if (png === TIMED_OUT) {
    capture.catch(() => undefined);
    throw BrowserCaptureError.of('capture_timeout');
  }

  const now = deps.now();
  // Retention failing must not cost the person their screenshot.
  await pruneCaptures({ home: deps.home, now, retentionDays: deps.retentionDays }).catch(() => undefined);
  return writeCapture(deps.home, captureName('screenshot', screenshotLabel(url), now, 'png'), png, { pageUrl });
}
