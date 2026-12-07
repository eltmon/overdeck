/**
 * Browser network settings on the wire (PAN-6047 WI-18, PRD §5.11): the `network` member of
 * `GET/PUT /api/browser/settings`, read from config.yaml's `browser.network` block.
 */
import { Schema } from "effect"

/**
 * PAN-6051 (T3-41): the WebSocket a paired phone opens, through its secure channel, to reach a dev
 * server on the machine's own loopback ("Open on this device"). The frames are the browser
 * tunnel's (`/ws/browser-tunnel`, PAN-6047).
 */
export const BROWSER_DEVICE_TUNNEL_PATH = "/ws/browser-device-tunnel"

export const BROWSER_LINKED_ROUTINGS = ["linked", "local"] as const
export const BrowserLinkedRouting = Schema.Literals(BROWSER_LINKED_ROUTINGS)
export type BrowserLinkedRouting = typeof BrowserLinkedRouting.Type

/** URL schemes `upstream_proxy.url` accepts; an empty URL means "use the environment". */
export const BROWSER_UPSTREAM_PROXY_SCHEMES = ["http:", "https:", "socks:", "socks5:"] as const

export const BrowserUpstreamProxy = Schema.Struct({
  /** http(s):// or socks5:// proxy URL; empty uses the environment. */
  url: Schema.String,
  /** Chromium bypass-list syntax. */
  bypass: Schema.String,
})
export type BrowserUpstreamProxy = typeof BrowserUpstreamProxy.Type

export const BrowserNetworkSettings = Schema.Struct({
  /** List the dev servers listening on this machine (T3-4). */
  portDiscovery: Schema.Boolean,
  /** Serve dev servers under readable `*.localhost` names (ORCA-26). */
  localhostLabels: Schema.Boolean,
  /** Browse a linked workspace's pages through that machine (ORCA-27). */
  linkedRouting: BrowserLinkedRouting,
  /** Environment ids that always browse from this machine. */
  linkedRoutingExceptions: Schema.Array(Schema.String),
  /** Give agents on linked machines this machine's browser (ORCA-24). */
  remoteAgents: Schema.Boolean,
  /** Environment ids that never get a bridge. */
  remoteAgentsExceptions: Schema.Array(Schema.String),
  /** Proxy the machine that dials uses (ORCA-30). */
  upstreamProxy: BrowserUpstreamProxy,
  /** Let paired phones open this machine's loopback dev servers natively (PAN-6051 T3-41). */
  phoneTunnel: Schema.Boolean,
})
export type BrowserNetworkSettings = typeof BrowserNetworkSettings.Type
