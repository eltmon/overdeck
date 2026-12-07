/**
 * The browser chrome shell on the host (PAN-6039, PRD §6.2, D-2). Every chrome feature is one
 * module (`chrome-probe.ts`, `tab-*.ts`) exporting a `TabChromeFeature`; this module lists them
 * and runs their hooks: `install` once per live page (server-browser.ts `onTabLive`), `onAttach`
 * per viewer (viewer.ts), `dispose` when the page goes (`onTabGone`). Inputs reach the features
 * through chrome-input.ts. A failing hook warns and never fails the tab or the other features.
 *
 * The feature types live in host-types.ts and `pushChromeOutput` in chrome-output.ts, leaves the
 * feature modules import, so no feature imports this module back.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { FILL_BROWSER_VIEWPORT } from '@overdeck/contracts';

import { feature as chromeProbe } from './chrome-probe.js';
import { feature as tabDocument } from './documents/document-address.js';
import { feature as recordingState } from './captures/user-recording.js';
import type { BrowserHostInternals, ServerTab, TabChromeFeature, TabChromeState, ViewerHandle } from './host-types.js';
import { feature as tabAudio } from './tab-audio.js';
import { feature as tabClipboard } from './tab-clipboard.js';
import { feature as tabContextMenu } from './tab-context-menu.js';
import { feature as tabDisplay } from './tab-display.js';
import { feature as tabDownloads } from './tab-downloads.js';
import { feature as tabDrop } from './tab-drop.js';
import { feature as tabFavicon } from './tab-favicon.js';
import { feature as tabFind } from './tab-find.js';
import { feature as tabHistory } from './tab-history.js';
import { feature as tabPasskeys } from './tab-passkeys.js';
import { feature as tabPasswords } from './tab-passwords.js';
import { feature as tabPdf } from './tab-pdf.js';
import { feature as tabPrint } from './tab-print.js';
import { feature as tabViewport } from './tab-viewport.js';
import { feature as tabExtensions } from './extensions/tab-extensions.js';

export { pushChromeOutput } from './chrome-output.js';
export type { ChromeInput, ChromeInputType, TabChromeFeature, TabChromeState } from './host-types.js';

/** In §6.1 order; the probe first, so features installed after it can subscribe to its events. */
export const TAB_CHROME_FEATURES: readonly TabChromeFeature[] = [
  chromeProbe,
  tabViewport,
  tabDisplay,
  tabAudio,
  tabFind,
  tabHistory,
  tabFavicon,
  tabDownloads,
  tabPdf,
  tabPrint,
  tabDrop,
  tabContextMenu,
  tabClipboard,
  // PAN-6046 (P10): saved passwords (detector, save prompt, fill).
  tabPasswords,
  // PAN-6046 (P10): passkey requests (watch, banner state, hold while an agent leads).
  tabPasskeys,
  // PAN-6052 (P16): which local document the tab shows and what it was refused; the tab's recording.
  tabDocument,
  recordingState,
  // PAN-6048 (P12): the extension toolbar, its inputs and the extension notices.
  tabExtensions,
];

/** A new page's chrome state: the snapshot's persisted values; history continues across a crash replacement. */
export function initialTabChrome(snapshot: BrowserTabSnapshot, previous?: TabChromeState): TabChromeState {
  return {
    viewportSetting: snapshot.viewportSetting ?? FILL_BROWSER_VIEWPORT,
    muted: snapshot.muted ?? false,
    audible: false,
    favicon: snapshot.favicon ?? null,
    pdf: snapshot.pdf ?? null,
    lastHistoryUrl: previous?.lastHistoryUrl ?? null,
  };
}

/** Each page's install run, so a viewer's attach hooks wait for it. */
const installs = new WeakMap<ServerTab, Promise<void>>();

export function installTabChrome(tab: ServerTab, internals: BrowserHostInternals): Promise<void> {
  const run = (async () => {
    for (const feature of TAB_CHROME_FEATURES) {
      if (!feature.install || tab.closing) continue;
      try {
        await feature.install(tab, internals);
      } catch (error) {
        internals.warn('[browser] chrome feature install failed:', error);
      }
    }
  })();
  installs.set(tab, run);
  return run;
}

export async function attachTabChrome(tab: ServerTab, viewer: ViewerHandle, internals: BrowserHostInternals): Promise<void> {
  await installs.get(tab);
  for (const feature of TAB_CHROME_FEATURES) {
    if (!feature.onAttach || tab.closing) continue;
    try {
      await feature.onAttach(tab, viewer, internals);
    } catch (error) {
      internals.warn('[browser] chrome feature attach failed:', error);
    }
  }
}

export function disposeTabChrome(tab: ServerTab): void {
  for (const feature of TAB_CHROME_FEATURES) {
    try {
      feature.dispose?.(tab);
    } catch {
      // The page is going away; one feature's cleanup must not stop the others'.
    }
  }
}
