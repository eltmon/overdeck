// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/contracts/src/desktopBrowser.ts @ 1773b175cbc
//
// PAN-6050 (browser epic PAN-6035, pillar P14 D-3): the desktop channel, the two
// inherited pipes between the desktop app's main process and its dashboard
// server child. Events go desktop → server on fd 3, commands go server → desktop
// on fd 4, one JSON object per line. Adaptations: Overdeck tabs have no thread,
// so tab-scoped variants carry `tabId` only, and channel- or partition-scoped
// variants (`hello`, `hostReady`, `turn`, the cookie and permission messages)
// carry no `tabId`. Added beyond t3code: hello, hostReady, humanInput, openTab,
// download, audible, permission and cookie messages, and the commands the server
// uses to create, close, zoom, mute and lock a native tab.
import { Option, Schema } from "effect"

import { BrowserTabId } from "./browser"
import { BrowserAppearance } from "./browser-profile"

/**
 * The door a desktop app in remote mode opens a remote machine's `localhost` through (PAN-6050
 * D-13); frames are P11's browser tunnel protocol, with `privateNetwork: "loopback"`.
 */
export const BROWSER_DESKTOP_TUNNEL_PATH = "/ws/browser-desktop-tunnel"
/** Close code when the preview tunnel is turned off while a connection is open. */
export const BROWSER_DESKTOP_TUNNEL_DISABLED_CLOSE_CODE = 4403

/** Version of the line protocol; the desktop sends it in `hello` first. */
export const DESKTOP_BROWSER_CHANNEL_VERSION = 1
/** Longest URL a `loadFailed` event carries; {@link desktopLoadFailedEvent} truncates. */
export const DESKTOP_BROWSER_URL_MAX_LENGTH = 2048

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const TabKey = { tabId: BrowserTabId }

/**
 * One native partition: a (profile, execution host) pair, plus incognito (D-5).
 * The desktop mints the Electron partition name from it; the server never sees that name.
 */
export const DesktopBrowserPartition = Schema.Struct({
  profileId: NonEmptyString,
  /** A linked execution host's environment id; null for this machine. */
  environmentId: Schema.NullOr(NonEmptyString),
  incognito: Schema.Boolean,
})
export type DesktopBrowserPartition = typeof DesktopBrowserPartition.Type

/**
 * One cookie as both engines describe it (D-6). Field names follow Playwright's
 * `Cookie`; the desktop converts to and from Electron's `session.cookies` shape.
 * `expires` is seconds since the epoch, -1 for a session cookie.
 */
export const DesktopBrowserCookie = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  domain: Schema.String,
  path: Schema.String,
  expires: Schema.Finite,
  httpOnly: Schema.Boolean,
  secure: Schema.Boolean,
  sameSite: Schema.Literals(["Strict", "Lax", "None"]),
  /** CHIPS partition key (top-level site); absent for an unpartitioned cookie. */
  partitionKey: Schema.optional(Schema.String),
})
export type DesktopBrowserCookie = typeof DesktopBrowserCookie.Type

/** A removed cookie's key, `name|domain|path|partitionKey` (D-6 rule 3). */
export const DesktopBrowserCookieKey = Schema.Struct({
  name: Schema.String,
  domain: Schema.String,
  path: Schema.String,
  partitionKey: Schema.optional(Schema.String),
})
export type DesktopBrowserCookieKey = typeof DesktopBrowserCookieKey.Type

export const DesktopBrowserDetachReason = Schema.Literals(["closed", "crashed", "renderer-gone", "devtools", "oversize"])
export type DesktopBrowserDetachReason = typeof DesktopBrowserDetachReason.Type

export const DesktopBrowserDownloadState = Schema.Literals(["progressing", "completed", "cancelled", "interrupted"])
export type DesktopBrowserDownloadState = typeof DesktopBrowserDownloadState.Type

/** Desktop main → server (fd 3). */
export const DesktopBrowserEvent = Schema.Union([
  /** First line on the channel. */
  Schema.Struct({
    type: Schema.Literal("hello"),
    version: Schema.Literal(DESKTOP_BROWSER_CHANNEL_VERSION),
    /** D-15: Touch ID passkeys are configured for native tabs (packaged, signed macOS build). */
    touchIdPasskeys: Schema.optional(Schema.Boolean),
  }),
  /** The main window's webview host layer finished mounting (true) or went away (false). */
  Schema.Struct({ type: Schema.Literal("hostReady"), ready: Schema.Boolean }),
  /** The tab's `<webview>` loaded far enough for the relay to serve it. */
  Schema.Struct({ type: Schema.Literal("attached"), ...TabKey }),
  /** Its `<webview>` went away: closed, crashed, renderer gone, devtools took the debugger, or a frame was too large. */
  Schema.Struct({ type: Schema.Literal("detached"), ...TabKey, reason: DesktopBrowserDetachReason }),
  /** One CDP message from the guest's debugger, as JSON text. */
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  /**
   * The tab's page failed to load. The desktop starts a tab's first load before
   * the server connects, so the server cannot always observe the failure itself.
   */
  Schema.Struct({
    type: Schema.Literal("loadFailed"),
    ...TabKey,
    url: Schema.String.check(Schema.isMaxLength(DESKTOP_BROWSER_URL_MAX_LENGTH)),
    code: Schema.Int,
    description: Schema.String,
  }),
  /** Its `<webview>` started or stopped being on screen in a desktop window. */
  Schema.Struct({ type: Schema.Literal("shown"), ...TabKey, shown: Schema.Boolean }),
  /** A person pressed a key or the pointer in the guest (throttled to one per 250 ms, D-9). */
  Schema.Struct({ type: Schema.Literal("humanInput"), ...TabKey }),
  /** The guest asked for a new tab (D-11); the server opens a host tab with the opener's owner and profile. */
  Schema.Struct({
    type: Schema.Literal("openTab"),
    openerTabId: BrowserTabId,
    url: Schema.String.check(Schema.isMaxLength(DESKTOP_BROWSER_URL_MAX_LENGTH)),
    background: Schema.Boolean,
  }),
  /** A download the desktop saved for a person (D-11). */
  Schema.Struct({
    type: Schema.Literal("download"),
    ...TabKey,
    id: NonEmptyString,
    state: DesktopBrowserDownloadState,
    receivedBytes: NonNegativeInt,
    totalBytes: NonNegativeInt,
    path: Schema.NullOr(Schema.String),
  }),
  /** The guest started or stopped playing unmuted sound (D-12). */
  Schema.Struct({ type: Schema.Literal("audible"), ...TabKey, audible: Schema.Boolean }),
  /** A page asked for a site permission; the desktop waits for `permissionDecision` (D-10). */
  Schema.Struct({
    type: Schema.Literal("permissionRequest"),
    ...TabKey,
    requestId: NonEmptyString,
    origin: Schema.String,
    permission: NonEmptyString,
  }),
  /** The partition's cookies changed (batched 100 ms, D-6 rule 3). */
  Schema.Struct({
    type: Schema.Literal("cookiesChanged"),
    partition: DesktopBrowserPartition,
    set: Schema.Array(DesktopBrowserCookie),
    removed: Schema.Array(DesktopBrowserCookieKey),
  }),
  /** The answer to `listCookies`. */
  Schema.Struct({
    type: Schema.Literal("cookieList"),
    requestId: NonEmptyString,
    cookies: Schema.Array(DesktopBrowserCookie),
    /** The jar could not be read; `cookies` is then empty and must not be read as "no cookies". */
    error: Schema.optional(Schema.String),
  }),
])
export type DesktopBrowserEvent = typeof DesktopBrowserEvent.Type

/** Server → desktop main (fd 4). */
export const DesktopBrowserCommand = Schema.Union([
  /** Create (or re-announce, every 1 s until `attached`) the tab's `<webview>`. */
  Schema.Struct({
    type: Schema.Literal("createTab"),
    ...TabKey,
    url: Schema.String.check(Schema.isMaxLength(DESKTOP_BROWSER_URL_MAX_LENGTH)),
    partition: Schema.Struct({
      ...DesktopBrowserPartition.fields,
      /** SOCKS proxy on this machine's loopback for a linked execution host (D-5); null for direct. */
      proxy: Schema.NullOr(Schema.Struct({ socksPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })) })),
      /** Wildcard patterns no request of the partition may match (PAN-8474); absent from an older server: no blocks on the partition. */
      blockedUrls: Schema.optional(Schema.Array(Schema.String)),
    }),
    zoomFactor: Schema.Finite,
    colorScheme: BrowserAppearance,
    audioMuted: Schema.Boolean,
    downloadsDir: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("closeTab"), ...TabKey }),
  /** One CDP message for the guest's debugger, as JSON text. */
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  /** The server's relay endpoint closed; the desktop detaches the debugger. */
  Schema.Struct({ type: Schema.Literal("release"), ...TabKey }),
  /** An agent pointer move or click, for the pane's agent cursor. */
  Schema.Struct({
    type: Schema.Literal("pointer"),
    ...TabKey,
    phase: Schema.Literals(["move", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  /** The size a streamed viewer or preset asks for; null fills the slot (D-12). */
  Schema.Struct({
    type: Schema.Literal("viewerSize"),
    ...TabKey,
    size: Schema.NullOr(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  }),
  /** Whether an agent turn runs, so the tabs it uses stay focused between steps. */
  Schema.Struct({ type: Schema.Literal("turn"), agentId: NonEmptyString, active: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("zoom"), ...TabKey, factor: Schema.Finite }),
  Schema.Struct({ type: Schema.Literal("audio"), ...TabKey, muted: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("permissionDecision"), requestId: NonEmptyString, allow: Schema.Boolean }),
  /** Make the partition's jar exactly `cookies` (the join merge, D-6 rule 1). */
  Schema.Struct({
    type: Schema.Literal("replaceCookies"),
    partition: DesktopBrowserPartition,
    cookies: Schema.Array(DesktopBrowserCookie),
  }),
  /** Apply a server-side diff to the partition's jar (D-6 rule 3). */
  Schema.Struct({
    type: Schema.Literal("applyCookies"),
    partition: DesktopBrowserPartition,
    set: Schema.Array(DesktopBrowserCookie),
    removed: Schema.Array(DesktopBrowserCookieKey),
  }),
  /** Ask for the partition's jar; the desktop answers `cookieList` with the same `requestId`. */
  Schema.Struct({ type: Schema.Literal("listCookies"), requestId: NonEmptyString, partition: DesktopBrowserPartition }),
  /** While an agent holds control the desktop drops the person's input to the guest (D-9). */
  Schema.Struct({ type: Schema.Literal("controlLock"), ...TabKey, agentHolds: Schema.Boolean }),
])
export type DesktopBrowserCommand = typeof DesktopBrowserCommand.Type

const decodeEvent = Schema.decodeUnknownOption(DesktopBrowserEvent)
const decodeCommand = Schema.decodeUnknownOption(DesktopBrowserCommand)

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/** Decodes one fd-3 line; null when it is not JSON or not a known event. */
export function decodeDesktopBrowserEventLine(line: string): DesktopBrowserEvent | null {
  return Option.getOrNull(decodeEvent(parseLine(line)))
}

/** Decodes one fd-4 line; null when it is not JSON or not a known command. */
export function decodeDesktopBrowserCommandLine(line: string): DesktopBrowserCommand | null {
  return Option.getOrNull(decodeCommand(parseLine(line)))
}

/** One channel line, newline included. */
export function encodeDesktopBrowserLine(message: DesktopBrowserEvent | DesktopBrowserCommand): string {
  return `${JSON.stringify(message)}\n`
}

/** A `loadFailed` event with its URL cut to {@link DESKTOP_BROWSER_URL_MAX_LENGTH}. */
export function desktopLoadFailedEvent(
  tabId: BrowserTabId,
  url: string,
  code: number,
  description: string,
): Extract<DesktopBrowserEvent, { type: "loadFailed" }> {
  return { type: "loadFailed", tabId, url: url.slice(0, DESKTOP_BROWSER_URL_MAX_LENGTH), code, description }
}

/** The sentences a native tab shows (people) or answers (agents) when a feature needs a streamed tab (D-8, §4). */
export const BROWSER_NATIVE_UNSUPPORTED_COPY = {
  recordingNeedsEngine:
    "Recording a desktop tab needs the browser engine. Run `pan browser setup`, or choose Stream this tab.",
  clipboard: "The clipboard tools work on streamed tabs. Use browser_open with render: 'server'.",
  devtools: "DevTools for desktop tabs: Stream this tab first.",
  pdf: "Saving a desktop tab as PDF works on streamed tabs. Use browser_open with render: 'server'.",
  desktopUnavailable: "The desktop app is not attached.",
  attachTimeout: "Opened as a streamed tab: the desktop app did not respond.",
} as const
export type BrowserNativeUnsupportedFeature = keyof typeof BROWSER_NATIVE_UNSUPPORTED_COPY
