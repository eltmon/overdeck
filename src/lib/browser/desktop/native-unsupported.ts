/**
 * What a native desktop tab cannot do the streamed way (PAN-6050 WI-24, P14 D-8, §4).
 *
 * Some features open an extra page in the tab's own browser context: the agent clipboard reader
 * (`withHelperPage`) and the recording encoder. A native tab's context is a desktop guest reached
 * through the relay, which can make no second page, so `helperPageFor` gives such a tab a page of
 * the server engine's shared scratch context instead. Without an installed engine that fails with
 * the D-8 sentence (`browser_native_unsupported`); the pane offers Stream this tab.
 *
 * The agent clipboard tools need the tab's own context, so they answer
 * `browser_native_unsupported` on a native tab.
 */
import { BROWSER_NATIVE_UNSUPPORTED_COPY, type BrowserNativeUnsupportedFeature } from '@overdeck/contracts';
import type { Page } from 'playwright-core';

import { BrowserAgentError } from '../agent-refs.js';
import type { ServerTab } from '../host-types.js';

let scratchPage: (() => Promise<Page>) | null = null;

/** desktop-tabs.ts: the engine's scratch page (starts the engine when it is installed). */
export function setNativeScratchPage(next: (() => Promise<Page>) | null): void {
  scratchPage = next;
}

/** The `browser_native_unsupported` error with a feature's sentence. */
export function nativeUnsupported(feature: BrowserNativeUnsupportedFeature): BrowserAgentError {
  return new BrowserAgentError('browser_native_unsupported', BROWSER_NATIVE_UNSUPPORTED_COPY[feature]);
}

/** D-8: a page beside the tab's, for work that must not run in the tab itself. */
export async function helperPageFor(tab: Pick<ServerTab, 'page'> & Partial<Pick<ServerTab, 'render'>>): Promise<Page> {
  if (tab.render !== 'desktop') return tab.page.context().newPage();
  if (scratchPage === null) throw nativeUnsupported('recordingNeedsEngine');
  try {
    return await scratchPage();
  } catch {
    throw nativeUnsupported('recordingNeedsEngine');
  }
}
