/**
 * Zoom and appearance per site (PAN-6039 WI-9, D-5, FR-7). `adjust{zoom}` steps through P8's
 * `BROWSER_ZOOM_PERCENTS` from the tab's current zoom (reset → `browser.default_zoom`, and the
 * site's stored zoom is removed); `adjust{appearance}` sets the site's colour scheme. Both are
 * written to P8's site display for (the tab's profile, its site), then applied to every live
 * tab of that profile on that site, as Chrome does, and each tab's snapshot gets the values. A
 * page with no site (about:blank, file:) changes only itself and nothing is stored.
 */
import { BROWSER_ZOOM_PERCENTS, type BrowserAppearance } from '@overdeck/contracts';
import { Effect } from 'effect';

import type { BrowserHostInternals, ServerTab, TabChromeFeature } from './host-types.js';
import { applyAppearance, normalizeZoomPercent, siteKey } from './site-display.js';
import { applyDisplayZoom } from './tab-viewport.js';

/** The zoom one step in or out from `percent`, held at the 25 % and 500 % ends. */
export function stepZoomPercent(percent: number, direction: 'in' | 'out'): number {
  const current = normalizeZoomPercent(percent);
  const index = BROWSER_ZOOM_PERCENTS.findIndex((value) => value === current);
  const next = direction === 'in' ? index + 1 : index - 1;
  return BROWSER_ZOOM_PERCENTS[Math.min(BROWSER_ZOOM_PERCENTS.length - 1, Math.max(0, next))]!;
}

interface DisplayChange {
  readonly zoomPercent?: number;
  readonly appearance?: BrowserAppearance;
}

const applyTo = async (tab: ServerTab, change: DisplayChange, internals: BrowserHostInternals) => {
  if (change.zoomPercent !== undefined) await applyDisplayZoom(tab, change.zoomPercent);
  if (change.appearance !== undefined) await applyAppearance(tab, change.appearance);
  await Effect.runPromise(Effect.ignore(internals.manager.setChrome(tab.tabId, change)));
};

/** Stores the change for the tab's site and applies it to every live tab of the profile on that site. */
async function changeDisplay(
  tab: ServerTab,
  internals: BrowserHostInternals,
  zoom: 'in' | 'out' | 'reset' | undefined,
  appearance: BrowserAppearance | undefined,
): Promise<void> {
  const config = internals.readConfig();
  const site = siteKey(tab.page.url());
  const stored = site === null ? null : await internals.siteDisplay(tab.profileId, site);
  const zoomPercent =
    zoom === undefined ? undefined : zoom === 'reset' ? config.defaultZoom : stepZoomPercent(tab.zoomFactor * 100, zoom);
  const change: DisplayChange = {
    ...(zoomPercent === undefined ? {} : { zoomPercent }),
    ...(appearance === undefined ? {} : { appearance }),
  };
  if (site === null) return applyTo(tab, change, internals);
  await internals.setSiteDisplay(tab.profileId, site, {
    // A reset removes the site's own zoom, so it follows the default again.
    zoomPercent: zoom === undefined ? (stored?.zoomPercent ?? null) : zoom === 'reset' ? null : (zoomPercent ?? null),
    appearance: appearance ?? stored?.appearance ?? null,
  });
  for (const other of internals.tabs.values()) {
    if (other.closing || other.profileId !== tab.profileId || siteKey(other.page.url()) !== site) continue;
    await applyTo(other, change, internals).catch((error: unknown) => internals.warn('[browser] site display apply failed:', error));
  }
}

export const feature: TabChromeFeature = {
  input: (tab, _viewer, message, internals) =>
    Effect.promise(async () => {
      if (message.type !== 'adjust' || (message.zoom === undefined && message.appearance === undefined)) return false;
      await changeDisplay(tab, internals, message.zoom, message.appearance);
      // `adjust` may carry other features' fields too, so every feature sees it.
      return false;
    }),
};
