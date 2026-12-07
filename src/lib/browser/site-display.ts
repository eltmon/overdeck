// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/site-settings/browser-page-zoom.ts @ 7ea5734d99fd2a73bcc3a450b8b4c53d3d54249d
// upstream: src/shared/browser/site-settings/browser-site-display.ts @ 7ea5734d99fd2a73bcc3a450b8b4c53d3d54249d
// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ 0ac6e29b503ebbb96b3be2fba763e0fd1699b6bb
//
// PAN-6044 adaptations (PRD §5.8, ORCA-19): the site key keeps a non-default port (Orca ignores
// ports), so `localhost:6006` and `localhost:5173` are different sites, and file: URLs have no
// site; zoom is a percent snapped to Orca's presets (nearest on Orca's log scale); t3code's
// `applyZoom` takes the percent and stores the factor on the tab; appearance is applied with
// CDP `Emulation.setEmulatedMedia` (prefers-color-scheme).
/**
 * Per-site display for the browser host: the site key, zoom presets, `applyZoom` and
 * `applyAppearance`.
 *
 * Hazard (P2/P3): `page.setViewportSize` drops the zoom override, so any later code that calls
 * it must call `applyZoom(tab, tab.zoomFactor * 100)` afterwards, as t3code's `applySetting` does.
 */
import { BROWSER_ZOOM_PERCENTS, type BrowserAppearance } from '@overdeck/contracts';

import { agentMediaFeatures, agentMediaFor } from './agent-media.js';
import type { ServerTab } from './host-types.js';
import { nativeZoom } from './desktop/native-chrome.js';

/** server-browser-contexts.ts launches Chromium with --force-device-scale-factor=2. */
const RENDER_SCALE = 2;

/** The display-settings site of a URL: `host` (hostname plus a non-default port) for http(s), else null. */
export function siteKey(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.host || null;
  } catch {
    // Not a URL; no site.
  }
  return null;
}

// Chrome's page zoom presets; Orca compares them as levels, log base 1.2 of the factor.
const ZOOM_LEVELS: readonly number[] = BROWSER_ZOOM_PERCENTS.map((percent) => Math.log(percent / 100) / Math.log(1.2));

/** The nearest zoom preset. Not a number counts as 100; zero or less as the smallest preset. */
export function normalizeZoomPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 100;
  if (percent <= 0) return BROWSER_ZOOM_PERCENTS[0];
  const level = Math.log(percent / 100) / Math.log(1.2);
  let nearest = 0;
  for (let index = 1; index < ZOOM_LEVELS.length; index++) {
    if (Math.abs(ZOOM_LEVELS[index]! - level) < Math.abs(ZOOM_LEVELS[nearest]! - level)) nearest = index;
  }
  return BROWSER_ZOOM_PERCENTS[nearest]!;
}

type DisplayTab = Pick<ServerTab, 'page' | 'cdp' | 'zoomFactor'> & Partial<Pick<ServerTab, 'tabId' | 'render'>>;

/**
 * Zooms the page: factor 1 restores the plain viewport; any other factor renders the viewport
 * divided by the factor at `2 × factor` device pixels per CSS pixel, so the stream keeps its size.
 */
export async function applyZoom(tab: DisplayTab, percent: number): Promise<void> {
  const factor = normalizeZoomPercent(percent) / 100;
  tab.zoomFactor = factor;
  // PAN-6050 D-12: a native tab's guest zooms itself; nothing is emulated in the page.
  if (nativeZoom(tab, factor)) return;
  const size = tab.page.viewportSize();
  if (!size) return;
  if (factor === 1) {
    await tab.page.setViewportSize(size);
    return;
  }
  await tab.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: Math.max(1, Math.round(size.width / factor)),
    height: Math.max(1, Math.round(size.height / factor)),
    deviceScaleFactor: RENDER_SCALE * factor,
    mobile: false,
  });
}

const lastAppearance = new WeakMap<object, BrowserAppearance | null>();

/**
 * Sets prefers-color-scheme; `system` (or no setting) removes the override. PAN-6043 (D-7): the
 * agent's media features and media type ride on the same call, since each call replaces them all.
 */
export async function applyAppearance(tab: Pick<ServerTab, 'cdp'>, appearance: BrowserAppearance | null): Promise<void> {
  lastAppearance.set(tab, appearance);
  const agent = agentMediaFor(tab);
  await tab.cdp.send('Emulation.setEmulatedMedia', {
    media: agent?.type ?? '',
    features: [
      { name: 'prefers-color-scheme', value: appearance === null || appearance === 'system' ? '' : appearance },
      ...agentMediaFeatures(agent),
    ],
  });
}

/** The appearance `applyAppearance` last applied to the tab (null when never). */
export const appearanceOf = (tab: object): BrowserAppearance | null => lastAppearance.get(tab) ?? null;
