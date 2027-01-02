import { describe, expect, it } from "vitest"
import { Schema } from "effect"

import {
  BROWSER_AGENT_ERROR_STATUS,
  BROWSER_NATIVE_UNSUPPORTED_COPY,
  BrowserAutomationOpenInput,
  BrowserTabRender,
  BrowserTabSnapshot,
  browserTabRenderOf,
  DESKTOP_BROWSER_URL_MAX_LENGTH,
  DesktopBrowserCommand,
  DesktopBrowserEvent,
  decodeDesktopBrowserCommandLine,
  decodeDesktopBrowserEventLine,
  desktopLoadFailedEvent,
  encodeDesktopBrowserLine,
} from "../index"

// PAN-6050 D-3: every desktop-channel line round-trips; anything else is dropped.

const PARTITION = { profileId: "default", environmentId: null, incognito: false } as const
const COOKIE = {
  name: "sid",
  value: "abc",
  domain: ".example.com",
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
} as const

const EVENTS: ReadonlyArray<DesktopBrowserEvent> = [
  { type: "hello", version: 1 },
  { type: "hostReady", ready: true },
  { type: "attached", tabId: "t1" },
  { type: "detached", tabId: "t1", reason: "renderer-gone" },
  { type: "cdp", tabId: "t1", message: '{"id":1,"result":{}}' },
  { type: "loadFailed", tabId: "t1", url: "https://example.com/", code: -105, description: "ERR_NAME_NOT_RESOLVED" },
  { type: "shown", tabId: "t1", shown: false },
  { type: "humanInput", tabId: "t1" },
  { type: "openTab", openerTabId: "t1", url: "https://example.com/next", background: true },
  { type: "download", tabId: "t1", id: "d1", state: "completed", receivedBytes: 10, totalBytes: 10, path: "/home/a/f.zip" },
  { type: "audible", tabId: "t1", audible: true },
  { type: "permissionRequest", tabId: "t1", requestId: "r1", origin: "https://example.com", permission: "geolocation" },
  {
    type: "cookiesChanged",
    partition: { profileId: "p1", environmentId: "env-1", incognito: true },
    set: [{ ...COOKIE, partitionKey: "https://example.com" }],
    removed: [{ name: "old", domain: "example.com", path: "/" }],
  },
  { type: "cookieList", requestId: "c1", cookies: [COOKIE] },
]

const COMMANDS: ReadonlyArray<DesktopBrowserCommand> = [
  {
    type: "createTab",
    tabId: "t1",
    url: "https://example.com/",
    partition: { ...PARTITION, proxy: { socksPort: 41000 } },
    zoomFactor: 1.25,
    colorScheme: "dark",
    audioMuted: false,
    downloadsDir: "/home/a/Downloads",
  },
  {
    type: "createTab",
    tabId: "t1",
    url: "about:blank",
    partition: { ...PARTITION, proxy: null, blockedUrls: ["*://*:3011/*"] },
    zoomFactor: 1,
    colorScheme: "system",
    audioMuted: false,
    downloadsDir: "/home/a/Downloads",
  },
  { type: "closeTab", tabId: "t1" },
  { type: "cdp", tabId: "t1", message: '{"id":1,"method":"Page.navigate"}' },
  { type: "release", tabId: "t1" },
  { type: "pointer", tabId: "t1", phase: "click", x: 10.5, y: 20 },
  { type: "viewerSize", tabId: "t1", size: { width: 390, height: 844 } },
  { type: "viewerSize", tabId: "t1", size: null },
  { type: "turn", agentId: "agent-pan-1", active: true },
  { type: "zoom", tabId: "t1", factor: 1.5 },
  { type: "audio", tabId: "t1", muted: true },
  { type: "permissionDecision", requestId: "r1", allow: false },
  { type: "replaceCookies", partition: PARTITION, cookies: [COOKIE] },
  { type: "applyCookies", partition: PARTITION, set: [COOKIE], removed: [{ name: "x", domain: "a.com", path: "/" }] },
  { type: "listCookies", requestId: "c1", partition: PARTITION },
  { type: "controlLock", tabId: "t1", agentHolds: true },
]

describe("desktop channel (PAN-6050 D-3)", () => {
  it.each(EVENTS)("round-trips event $type", (event) => {
    const line = encodeDesktopBrowserLine(event)
    expect(line.endsWith("\n")).toBe(true)
    expect(decodeDesktopBrowserEventLine(line.trim())).toEqual(event)
  })

  it.each(COMMANDS)("round-trips command $type", (command) => {
    expect(decodeDesktopBrowserCommandLine(encodeDesktopBrowserLine(command).trim())).toEqual(command)
  })

  it("covers every event and command variant", () => {
    expect(new Set(EVENTS.map((event) => event.type)).size).toBe(DesktopBrowserEvent.members.length)
    expect(new Set(COMMANDS.map((command) => command.type)).size).toBe(DesktopBrowserCommand.members.length)
  })

  it("drops an unknown type, a bad field and a line that is not JSON", () => {
    expect(decodeDesktopBrowserEventLine('{"type":"explode","tabId":"t1"}')).toBeNull()
    expect(decodeDesktopBrowserCommandLine('{"type":"explode","tabId":"t1"}')).toBeNull()
    expect(decodeDesktopBrowserEventLine('{"type":"hello","version":2}')).toBeNull()
    expect(decodeDesktopBrowserEventLine('{"type":"detached","tabId":"t1","reason":"bored"}')).toBeNull()
    expect(decodeDesktopBrowserEventLine("not json")).toBeNull()
  })

  it("truncates a loadFailed URL to 2048 characters", () => {
    const long = `https://example.com/${"a".repeat(3000)}`
    const event = desktopLoadFailedEvent("t1", long, -3, "aborted")
    expect(event.url).toHaveLength(DESKTOP_BROWSER_URL_MAX_LENGTH)
    expect(Schema.decodeUnknownSync(DesktopBrowserEvent)(event)).toEqual(event)
    expect(decodeDesktopBrowserEventLine(JSON.stringify({ ...event, url: long }))).toBeNull()
  })
})

describe("render mode and native-unsupported errors (PAN-6050)", () => {
  const decodes = (schema: Schema.Codec<unknown>, value: unknown) =>
    Schema.decodeUnknownOption(schema as Schema.Codec<unknown, unknown>)(value)._tag === "Some"

  it("maps browser_native_unsupported to 409 and carries the sentences", () => {
    expect(BROWSER_AGENT_ERROR_STATUS.browser_native_unsupported).toBe(409)
    expect(BROWSER_NATIVE_UNSUPPORTED_COPY.clipboard).toContain("render: 'server'")
  })

  it("lets browser_open ask only for a streamed tab", () => {
    expect(decodes(BrowserAutomationOpenInput as never, { render: "server" })).toBe(true)
    expect(decodes(BrowserAutomationOpenInput as never, { render: "desktop" })).toBe(false)
  })

  it("reads a snapshot without render as a streamed tab", () => {
    const snapshot = Schema.decodeUnknownSync(BrowserTabSnapshot)({
      tabId: "t1",
      owner: { kind: "floating" },
      profileId: "default",
      navStatus: { _tag: "Idle" },
      lifecycle: { _tag: "Live" },
      canGoBack: false,
      canGoForward: false,
      viewport: { width: 1280, height: 800 },
      hidden: false,
      createdAt: "2026-12-07T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
    })
    expect(snapshot.render).toBeUndefined()
    expect(browserTabRenderOf(snapshot)).toBe("server")
    expect(browserTabRenderOf({ render: "desktop" })).toBe("desktop")
  })

  it("decodes a snapshot render field and rejects other values", () => {
    expect("render" in BrowserTabSnapshot.fields).toBe(true)
    expect(decodes(BrowserTabRender as never, "desktop")).toBe(true)
    expect(decodes(BrowserTabRender as never, "native")).toBe(false)
  })
})
