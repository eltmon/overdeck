// PAN-6049 (browser epic PAN-6035, pillar P13): docked DevTools.
//
// The dashboard serves Chromium's own DevTools frontend (read from the
// engine's `devtools://devtools/bundled/*` files) under
// BROWSER_DEVTOOLS_FRONTEND_PREFIX and relays its CDP traffic to the tab's
// page over BROWSER_DEVTOOLS_SOCKET_PATH. No debugging port is ever opened.
import { Schema } from "effect"

/** GET `<prefix>/<revision>/<path>`: a DevTools frontend file. */
export const BROWSER_DEVTOOLS_FRONTEND_PREFIX = "/api/browser/devtools"
/** GET `<path>?tabId=<id>`: the CDP relay socket for one tab. */
export const BROWSER_DEVTOOLS_SOCKET_PATH = "/ws/browser-devtools"
/** The frontend's entry page. */
export const BROWSER_DEVTOOLS_ENTRY = "devtools_app.html"
/** At most this many DevTools sockets per tab. */
export const BROWSER_DEVTOOLS_MAX_PER_TAB = 4

/** WebSocket close codes of the DevTools relay socket. */
export const BROWSER_DEVTOOLS_CLOSE = {
  /** The viewer's credential was revoked. */
  revoked: 4401,
  /** The tab does not exist or was closed. */
  tabGone: 4404,
  /** The tab already has BROWSER_DEVTOOLS_MAX_PER_TAB DevTools sockets. */
  limit: 4409,
  /** The tab's page closed or was replaced; reconnect attaches to the new page. */
  pageReplaced: 4410,
  /** The relay cannot attach (Playwright internals missing). */
  unsupported: 4501,
} as const

/** Answer of `POST /api/browser/tabs/:tabId/devtools`. */
export const BrowserDevToolsOpenResult = Schema.Struct({
  /** Hex engine revision; keys the frontend cache and the asset URL. */
  revision: Schema.String,
  /** `/api/browser/devtools/<revision>/devtools_app.html` */
  frontendPath: Schema.String,
  /** `/ws/browser-devtools?tabId=<url-encoded id>` */
  socketPath: Schema.String,
})
export type BrowserDevToolsOpenResult = typeof BrowserDevToolsOpenResult.Type

/** The `error` field of a refused DevTools open. */
export const BrowserDevToolsErrorReason = Schema.Literals([
  "tab_not_found",
  "tab_not_live",
  "devtools_limit",
  "devtools_unsupported",
  "devtools_frontend_unavailable",
])
export type BrowserDevToolsErrorReason = typeof BrowserDevToolsErrorReason.Type
