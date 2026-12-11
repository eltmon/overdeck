/**
 * The tab's viewport setting (PAN-6039 WI-8, D-6, FR-8, T3-8): Fill follows the controller's
 * pane (P2), a Preset is a device in an orientation, Freeform a fixed size. It follows the order
 * of t3code's `applySetting` (viewport, then touch emulation, then zoom again) without its code;
 * the user agent stays unchanged, and the setting persists per tab (`chrome_json`).
 *
 * Every size change goes through `applyViewportSize` in one order: `page.setViewportSize` →
 * touch emulation for the setting's preset category (Phone and Tablet only) → `applyZoom` again
 * (setViewportSize drops the zoom override, P8's hazard) → a `viewport` output with the CSS
 * layout size (`size ÷ zoom`), which is what viewers map input against. `applyDisplayZoom` is
 * P8's `applyZoom` plus that output, so a zoom change also reaches the viewers.
 */
import {
  BROWSER_VIEWPORT_PRESETS,
  fixedViewportSize,
  type BrowserViewportSetting,
  type BrowserViewportSize,
} from '@overdeck/contracts';
import { Effect } from 'effect';

import { pushChromeOutput } from './chrome-output.js';
import type { BrowserHostInternals, ServerTab, TabChromeFeature, ViewerHandle } from './host-types.js';
import { nativeViewerSize } from './desktop/native-chrome.js';
import { applyZoom } from './site-display.js';
import { DEFAULT_TAB_VIEWPORT } from './tab-manager.js';

type ViewportTab = Pick<ServerTab, 'page' | 'cdp' | 'zoomFactor' | 'viewerSet' | 'closing' | 'control'> &
  Partial<Pick<ServerTab, 'tabId' | 'render'>> & {
    readonly chrome: Pick<ServerTab['chrome'], 'viewportSetting'>;
  };

/** The controller's latest Fill size per page, kept while a fixed setting is on. */
const fillSizes = new WeakMap<object, BrowserViewportSize>();

/** The CSS layout size of a page size at the tab's zoom. */
export const layoutSize = (tab: Pick<ServerTab, 'zoomFactor'>, size: BrowserViewportSize): BrowserViewportSize => ({
  width: Math.max(1, Math.round(size.width / tab.zoomFactor)),
  height: Math.max(1, Math.round(size.height / tab.zoomFactor)),
});

const pushLayoutViewport = (tab: Pick<ServerTab, 'page' | 'zoomFactor' | 'viewerSet' | 'closing' | 'control'>, viewer?: ViewerHandle) => {
  const size = tab.page.viewportSize();
  if (!size) return;
  const output = { type: 'viewport', ...layoutSize(tab, size) } as const;
  if (viewer) viewer.push(output);
  else pushChromeOutput(tab as ServerTab, output);
};

/** Touch input for Phone and Tablet presets; Fill, Freeform and Desktop presets use a mouse. */
const touchFor = (setting: BrowserViewportSetting): boolean => {
  if (setting._tag !== 'Preset') return false;
  const category = BROWSER_VIEWPORT_PRESETS.find((preset) => preset.id === setting.presetId)?.category;
  return category === 'Phone' || category === 'Tablet';
};

/** D-6: viewport, touch, zoom, then the layout size to every viewer. */
export async function applyViewportSize(tab: ViewportTab, size: BrowserViewportSize): Promise<void> {
  // PAN-6050 D-12: a native tab's guest is sized in the desktop (Fill: its slot); no emulation.
  if (nativeViewerSize(tab, tab.chrome.viewportSetting._tag === 'Fill' ? null : size)) return;
  await tab.page.setViewportSize(size);
  const touch = touchFor(tab.chrome.viewportSetting);
  await tab.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
  if (tab.zoomFactor !== 1) await applyZoom(tab, tab.zoomFactor * 100);
  if (!tab.closing) pushLayoutViewport(tab);
}

/** P8's `applyZoom`, then the new layout size to every viewer. */
export async function applyDisplayZoom(
  tab: Pick<ServerTab, 'page' | 'cdp' | 'zoomFactor' | 'viewerSet' | 'closing' | 'control'>,
  percent: number,
): Promise<void> {
  await applyZoom(tab, percent);
  if (!tab.closing) pushLayoutViewport(tab);
}

/** The page size a setting asks for: Fill is the controller's latest size, else 1280×800. */
export const settingSize = (tab: object, setting: BrowserViewportSetting): BrowserViewportSize =>
  fixedViewportSize(setting) ?? fillSizes.get(tab) ?? DEFAULT_TAB_VIEWPORT;

/** Applies a setting to the page and records the size in the snapshot and the restore list. */
async function applySetting(tab: ServerTab, setting: BrowserViewportSetting, internals: BrowserHostInternals): Promise<void> {
  tab.chrome.viewportSetting = setting;
  const size = settingSize(tab, setting);
  await applyViewportSize(tab, size);
  await Effect.runPromise(Effect.ignore(internals.manager.resize({ tabId: tab.tabId, viewport: size })));
  internals.updateStored(tab.tabId, { viewport: size });
}

/**
 * A controller's pane size (P2's `resize`): under Fill it sizes the page; under a fixed setting
 * it is only remembered for a later return to Fill. Returns the size applied, or null.
 */
export async function resizeToFill(tab: ServerTab, size: BrowserViewportSize): Promise<BrowserViewportSize | null> {
  fillSizes.set(tab, size);
  if (tab.chrome.viewportSetting._tag !== 'Fill') return null;
  // PAN-6050: the size a viewer asks for; the guest takes it only while no desktop pane shows it.
  if (nativeViewerSize(tab, size)) return size;
  const current = tab.page.viewportSize();
  if (current?.width === size.width && current.height === size.height) return null;
  await applyViewportSize(tab, size);
  return size;
}

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    const snapshot = await Effect.runPromise(Effect.option(internals.manager.get(tab.tabId)));
    const stored = snapshot._tag === 'Some' ? snapshot.value.viewportSetting : undefined;
    const setting = stored ?? internals.readConfig().defaultViewport;
    if (setting._tag === 'Fill' && tab.zoomFactor === 1) return;
    await applySetting(tab, setting, internals);
    if (stored === undefined) await Effect.runPromise(Effect.ignore(internals.manager.setChrome(tab.tabId, { viewportSetting: setting })));
  },
  // The viewer's first `viewport` is the page size; at a zoom other than 100 % the layout size differs.
  onAttach: async (tab, viewer) => {
    if (tab.zoomFactor !== 1) pushLayoutViewport(tab, viewer);
  },
  input: (tab, _viewer, message, internals) =>
    Effect.promise(async () => {
      if (message.type !== 'adjust' || message.viewport === undefined) return false;
      const setting = message.viewport;
      await applySetting(tab, setting, internals);
      await Effect.runPromise(Effect.ignore(internals.manager.setChrome(tab.tabId, { viewportSetting: setting })));
      internals.updateStored(tab.tabId, { chrome: { viewportSetting: setting, muted: tab.chrome.muted } });
      // `adjust` may carry other features' fields too, so every feature sees it.
      return false;
    }),
};
