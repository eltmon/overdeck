/**
 * Chrome outputs to a tab's viewers (PAN-6039, §6.2). A leaf module so the chrome feature
 * modules can push outputs without importing tab-chrome.ts, which imports them.
 */
import type { BrowserViewerOutput } from '@overdeck/contracts';

import type { ServerTab } from './host-types.js';

/** Pushes an output to every viewer of the tab, or only the controller. */
export function pushChromeOutput(
  tab: ServerTab,
  output: BrowserViewerOutput,
  options: { readonly controllerOnly?: boolean } = {},
): void {
  if (tab.closing) return;
  for (const viewer of tab.viewerSet) {
    if (options.controllerOnly === true && tab.control.controller !== viewer.id) continue;
    viewer.push(output);
  }
}
