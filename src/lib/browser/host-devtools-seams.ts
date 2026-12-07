/**
 * The browser host's P13 seam (PAN-6049 WI-4): the DevTools reader page. The DevTools frontend
 * route reads Chromium's bundled frontend (`devtools://devtools/bundled/*`) through a page in a
 * fresh, JavaScript-disabled context of the engine's shared browser, so the frontend always
 * matches the engine and works offline (D-3). A cold launch is gated like a partition launch
 * (D-17). Split out of server-browser.ts to keep that file under its size cap.
 */
import { Effect } from 'effect';
import type { Page } from 'playwright-core';

import { toServerBrowserError, type ServerBrowserError } from './host-errors.js';
import type { BrowserContextsPool } from './server-browser-deps.js';

export interface ServerBrowserDevToolsSeams {
  /** A page in a fresh JavaScript-disabled shared context, for the DevTools reader (PAN-6049 D-3). */
  readonly devToolsReaderPage: Effect.Effect<Page, ServerBrowserError>;
}

export const makeDevToolsSeams = (input: {
  readonly ensureEngine: (force: boolean) => Promise<BrowserContextsPool>;
  /** `assertLaunchHeadroom({ force: false }, engineDeps)`: refuses when the host lacks memory. */
  readonly headroom: () => Promise<void>;
}): ServerBrowserDevToolsSeams => ({
  devToolsReaderPage: Effect.tryPromise({
    try: async () => {
      await input.headroom();
      return (await input.ensureEngine(false)).scratchPage({ javaScriptEnabled: false });
    },
    catch: toServerBrowserError,
  }),
});
