import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"

import { BrowserTabEvent, BrowserTabOwner, BrowserTabSnapshot, BrowserViewportSetting } from "../browser"
import {
  BROWSER_SEARCH_URL_TEMPLATES,
  BROWSER_VIEWPORT_PRESETS,
  BrowserGeneralSettings,
  fixedViewportSize,
  isValidSearchUrlTemplate,
  resolveAddressInput,
  resolveSearchUrlTemplate,
  sameBrowserTabOwner,
} from "../browser-chrome"
import { BrowserStreamInput, BrowserViewerOutput } from "../browser-stream"
import { resolveAddressInput as resolveAddressInputFromPackage } from "../index"

// PAN-6039 (P3): the browser chrome wire contract and its pure helpers.

const DDG = BROWSER_SEARCH_URL_TEMPLATES.duckduckgo

describe("resolveAddressInput", () => {
  it("opens a schemeless loopback host over http and a `?` prefix as a search", () => {
    expect(resolveAddressInput("localhost:5173", DDG)).toEqual({ kind: "url", url: "http://localhost:5173/" })
    expect(resolveAddressInput("?example.com", DDG)).toEqual({
      kind: "search",
      url: "https://duckduckgo.com/?q=example.com",
    })
  })

  it("opens a schemeless public host over https and keeps explicit URLs", () => {
    expect(resolveAddressInput("example.com/docs", DDG)).toEqual({ kind: "url", url: "https://example.com/docs" })
    expect(resolveAddressInput("  http://example.com  ", DDG)).toEqual({ kind: "url", url: "http://example.com/" })
    expect(resolveAddressInput("app.localhost:3000", DDG)).toEqual({ kind: "url", url: "http://app.localhost:3000/" })
    expect(resolveAddressInput("about:blank", DDG)).toEqual({ kind: "url", url: "about:blank" })
  })

  it("searches text with spaces or without a dot, with the given template", () => {
    const google = BROWSER_SEARCH_URL_TEMPLATES.google
    expect(resolveAddressInput("effect schema docs", google)).toEqual({
      kind: "search",
      url: "https://www.google.com/search?q=effect%20schema%20docs",
    })
    expect(resolveAddressInput("overdeck", DDG).kind).toBe("search")
  })

  it("never returns a non-web scheme as a URL", () => {
    for (const text of ["javascript:alert(1)", "data:text/html,hi", "mailto:a@b.c", "ftp://x.y"]) {
      expect(resolveAddressInput(text, DDG).kind, text).toBe("search")
    }
    // PAN-6052: a file address is a document, which opens only through the tab routes (never a stream URL).
    expect(resolveAddressInput("file:///etc/passwd", DDG).kind).toBe("document")
  })

  it("resolves blank input and a bare `?` to about:blank", () => {
    expect(resolveAddressInput("   ", DDG)).toEqual({ kind: "url", url: "about:blank" })
    expect(resolveAddressInput("?", DDG)).toEqual({ kind: "url", url: "about:blank" })
  })

  it("is exported from the package entry", () => {
    expect(resolveAddressInputFromPackage).toBe(resolveAddressInput)
  })
})

describe("resolveAddressInput documents (PAN-6052)", () => {
  it("turns file:// input, POSIX absolute paths and Windows drive paths into file:/// documents", () => {
    expect(resolveAddressInput("/home/u/p/site/index.html")).toEqual({ kind: "document", url: "file:///home/u/p/site/index.html" })
    expect(resolveAddressInput("C:\\p\\a.pdf")).toEqual({ kind: "document", url: "file:///C:/p/a.pdf" })
    expect(resolveAddressInput("file:///p/site/index.html")).toEqual({ kind: "document", url: "file:///p/site/index.html" })
    expect(resolveAddressInput("/home/u/my docs/a b.html").url).toBe("file:///home/u/my%20docs/a%20b.html")
  })

  it("leaves URLs and searches alone", () => {
    expect(resolveAddressInput("localhost:5173").kind).toBe("url")
    expect(resolveAddressInput("//cdn.example.com/x").kind).not.toBe("document")
    expect(resolveAddressInput("? /home/u").kind).toBe("search")
    // A bare path without a document extension is not a document (review finding).
    expect(resolveAddressInput("/r/programming").kind).toBe("search")
    expect(resolveAddressInput("/usr/share/doc").kind).toBe("search")
  })
})

describe("search templates", () => {
  it("falls back to DuckDuckGo for a custom template without %s", () => {
    expect(resolveSearchUrlTemplate({ searchEngine: "custom", customSearchUrl: "https://search.example/?q=" })).toBe(DDG)
  })

  it("uses a valid custom template and the named engines", () => {
    expect(resolveSearchUrlTemplate({ searchEngine: "custom", customSearchUrl: " https://s.example/?q=%s " })).toBe(
      "https://s.example/?q=%s",
    )
    expect(resolveSearchUrlTemplate({ searchEngine: "kagi", customSearchUrl: "" })).toBe("https://kagi.com/search?q=%s")
  })

  it("rejects %s in the host and non-http schemes", () => {
    expect(isValidSearchUrlTemplate("https://%s.example/")).toBe(false)
    expect(isValidSearchUrlTemplate("ftp://s.example/?q=%s")).toBe(false)
    expect(isValidSearchUrlTemplate("https://s.example/search/%s")).toBe(true)
  })
})

describe("viewport", () => {
  it("rotates iphone-se to landscape and returns null for Fill", () => {
    expect(fixedViewportSize({ _tag: "Preset", presetId: "iphone-se", orientation: "landscape" })).toEqual({
      width: 667,
      height: 375,
    })
    expect(fixedViewportSize({ _tag: "Fill" })).toBeNull()
  })

  it("swaps against a preset's native orientation", () => {
    expect(fixedViewportSize({ _tag: "Preset", presetId: "nest-hub", orientation: "portrait" })).toEqual({
      width: 600,
      height: 1024,
    })
    expect(fixedViewportSize({ _tag: "Preset", presetId: "nest-hub", orientation: "landscape" })).toEqual({
      width: 1024,
      height: 600,
    })
    expect(fixedViewportSize({ _tag: "Freeform", width: 800, height: 600 })).toEqual({ width: 800, height: 600 })
  })

  it("lists 20 presets with t3code's devices first and Orca's widths last", () => {
    expect(BROWSER_VIEWPORT_PRESETS).toHaveLength(20)
    expect(BROWSER_VIEWPORT_PRESETS[0]).toMatchObject({ id: "iphone-se", width: 375, height: 667 })
    expect(BROWSER_VIEWPORT_PRESETS.slice(-3).map((preset) => [preset.id, preset.width, preset.height])).toEqual([
      ["laptop", 1440, 900],
      ["laptop-small", 1024, 768],
      ["desktop", 1920, 1080],
    ])
  })

  it("refuses a Freeform size outside the limits", () => {
    const decode = Schema.decodeUnknownOption(BrowserViewportSetting)
    expect(Option.isSome(decode({ _tag: "Freeform", width: 3840, height: 2160 }))).toBe(true)
    expect(Option.isNone(decode({ _tag: "Freeform", width: 200, height: 600 }))).toBe(true)
    expect(Option.isNone(decode({ _tag: "Freeform", width: 3840, height: 3840 }))).toBe(true)
    expect(Option.isNone(decode({ _tag: "Preset", presetId: "nokia-3310", orientation: "portrait" }))).toBe(true)
  })
})

describe("sameBrowserTabOwner", () => {
  it("compares floating owners by group", () => {
    expect(sameBrowserTabOwner({ kind: "floating", group: "g1" }, { kind: "floating", group: "g2" })).toBe(false)
    expect(sameBrowserTabOwner({ kind: "floating", group: "g1" }, { kind: "floating", group: "g1" })).toBe(true)
    expect(sameBrowserTabOwner({ kind: "floating" }, { kind: "floating" })).toBe(true)
    expect(sameBrowserTabOwner({ kind: "floating" }, { kind: "floating", group: "g1" })).toBe(false)
  })

  it("compares conversation and issue owners by key", () => {
    expect(sameBrowserTabOwner({ kind: "issue", issueId: "PAN-1" }, { kind: "issue", issueId: "PAN-1" })).toBe(true)
    expect(sameBrowserTabOwner({ kind: "issue", issueId: "PAN-1" }, { kind: "conversation", name: "PAN-1" })).toBe(false)
    expect(sameBrowserTabOwner({ kind: "conversation", name: "a" }, { kind: "conversation", name: "b" })).toBe(false)
  })

  it("decodes a floating owner with and without a group", () => {
    const decode = Schema.decodeUnknownSync(BrowserTabOwner)
    expect(decode({ kind: "floating", group: "pane-1" })).toEqual({ kind: "floating", group: "pane-1" })
    expect(decode({ kind: "floating" })).toEqual({ kind: "floating" })
  })
})

const BASE_SNAPSHOT = {
  tabId: "tab-1",
  owner: { kind: "issue", issueId: "PAN-6039" },
  profileId: "default",
  executionHost: { kind: "local" },
  navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
  lifecycle: { _tag: "Live" },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  // PAN-6042: written by every current server; older rows decode to null.
  agent: null,
  createdAt: "2026-12-05T00:00:00.000Z",
  updatedAt: "2026-12-05T00:00:00.000Z",
}

const CHROME_SNAPSHOT = {
  ...BASE_SNAPSHOT,
  viewportSetting: { _tag: "Preset", presetId: "pixel-7", orientation: "portrait" },
  zoomPercent: 125,
  appearance: "dark",
  muted: true,
  audible: false,
  favicon: "data:image/png;base64,iVBORw0KGgo=",
  pdf: { url: "https://example.com/a.pdf", fileName: "a.pdf" },
}

describe("snapshot and events", () => {
  it("decodes a snapshot without the P3 fields", () => {
    expect(Schema.decodeUnknownSync(BrowserTabSnapshot)(BASE_SNAPSHOT)).toEqual(BASE_SNAPSHOT)
  })

  it("round-trips a snapshot with every P3 field", () => {
    const decoded = Schema.decodeUnknownSync(BrowserTabSnapshot)(CHROME_SNAPSHOT)
    expect(Schema.encodeSync(BrowserTabSnapshot)(decoded)).toEqual(CHROME_SNAPSHOT)
  })

  it("refuses a favicon that is not a PNG data URL", () => {
    const decode = Schema.decodeUnknownOption(BrowserTabSnapshot)
    expect(Option.isNone(decode({ ...BASE_SNAPSHOT, favicon: "https://example.com/favicon.ico" }))).toBe(true)
    expect(Option.isNone(decode({ ...BASE_SNAPSHOT, favicon: `data:image/png;base64,${"A".repeat(8200)}` }))).toBe(true)
  })

  it("decodes the chrome tab event", () => {
    const event = {
      type: "chrome",
      tabId: "tab-1",
      createdAt: "2026-12-05T00:00:00.000Z",
      serverEpoch: "epoch",
      revision: 3,
    }
    expect(Schema.decodeUnknownSync(BrowserTabEvent)(event)).toEqual(event)
  })
})

const CHROME_INPUTS: ReadonlyArray<Record<string, unknown>> = [
  { type: "adjust", viewport: { _tag: "Freeform", width: 800, height: 600 } },
  { type: "adjust", zoom: "in", appearance: "light", muted: false },
  { type: "adjust" },
  { type: "dropStart", x: 10, y: 20.5, count: 2 },
  { type: "find", text: "needle", forward: true, findNext: false },
  { type: "findStop" },
  { type: "editCommand", command: "copy" },
  { type: "contextAction", menuId: "menu-1", action: "saveImage" },
  { type: "paste", text: "hello", html: "<b>hello</b>" },
  { type: "paste", text: "" },
]

const BAD_INPUTS: ReadonlyArray<Record<string, unknown>> = [
  { type: "adjust", zoom: "double" },
  { type: "dropStart", x: 0, y: 0, count: 0 },
  { type: "dropStart", x: 0, y: 0, count: 21 },
  { type: "find", text: "", forward: true, findNext: false },
  { type: "find", text: "x".repeat(1001), forward: true, findNext: false },
  { type: "editCommand", command: "print" },
  { type: "contextAction", menuId: "m", action: "openLink" },
  { type: "paste", text: "x".repeat(1_000_001) },
]

const DOWNLOAD = {
  id: "dl-1",
  fileName: "report.pdf",
  url: "https://example.com/report.pdf",
  state: "completed",
  sizeBytes: 1024,
  startedAt: "2026-12-05T00:00:00.000Z",
  completedAt: "2026-12-05T00:00:01.000Z",
  error: null,
}

const CHROME_OUTPUTS: ReadonlyArray<Record<string, unknown>> = [
  { type: "tabs", tabs: [BASE_SNAPSHOT, CHROME_SNAPSHOT] },
  { type: "linkHover", url: "https://example.com/next" },
  { type: "linkHover", url: null },
  { type: "shortcut", action: "zoomReset" },
  {
    type: "contextMenu",
    id: "menu-1",
    x: 5,
    y: 6,
    linkUrl: null,
    imageUrl: "https://example.com/cat.png",
    selectionText: "",
    editable: false,
  },
  { type: "clipboard", text: "copied" },
  { type: "clipboard", image: { mime: "image/png", base64: "iVBORw0KGgo=" } },
  { type: "findResult", text: "needle", activeIndex: -1, total: 0, capped: false },
  { type: "findResult", text: "a", activeIndex: 999, total: 1000, capped: true },
  { type: "downloads", items: [DOWNLOAD, { ...DOWNLOAD, id: "dl-2", state: "inProgress", sizeBytes: null, completedAt: null }] },
  { type: "dropTicket", id: "drop-1", expiresAt: "2026-12-05T00:01:00.000Z" },
]

describe("stream inputs and outputs", () => {
  const decodeInput = Schema.decodeUnknownOption(BrowserStreamInput)

  it("round-trips every chrome input", () => {
    for (const input of CHROME_INPUTS) {
      const decoded = decodeInput(input)
      expect(Option.isSome(decoded), JSON.stringify(input)).toBe(true)
      expect(Schema.encodeUnknownSync(BrowserStreamInput)(Option.getOrThrow(decoded))).toEqual(input)
    }
  })

  it("drops malformed chrome inputs", () => {
    for (const input of BAD_INPUTS) expect(Option.isNone(decodeInput(input)), JSON.stringify(input)).toBe(true)
  })

  it("round-trips every chrome output", () => {
    for (const output of CHROME_OUTPUTS) {
      const decoded = Schema.decodeUnknownSync(BrowserViewerOutput)(output)
      expect(Schema.encodeUnknownSync(BrowserViewerOutput)(decoded)).toEqual(output)
    }
  })

  it("refuses more downloads than one tab lists and a find total over the cap", () => {
    const decode = Schema.decodeUnknownOption(BrowserViewerOutput)
    const items = Array.from({ length: 21 }, (_, index) => ({ ...DOWNLOAD, id: `dl-${index}` }))
    expect(Option.isNone(decode({ type: "downloads", items }))).toBe(true)
    expect(Option.isNone(decode({ type: "findResult", text: "a", activeIndex: 0, total: 1001, capped: true }))).toBe(true)
  })
})

describe("general settings", () => {
  it("decodes the defaults and refuses a zoom that is not a step", () => {
    const settings = {
      searchEngine: "duckduckgo",
      customSearchUrl: "",
      openLinksIn: "overdeck",
      homePage: null,
      defaultZoom: 100,
      defaultAppearance: "system",
      defaultViewport: { _tag: "Fill" },
      downloadsDir: "/home/user/Downloads",
      keepSessionCookies: true,
      offerToSavePasswords: true,
      passwordFillReauth: false,
    }
    expect(Schema.decodeUnknownSync(BrowserGeneralSettings)(settings)).toEqual(settings)
    expect(Option.isNone(Schema.decodeUnknownOption(BrowserGeneralSettings)({ ...settings, defaultZoom: 105 }))).toBe(
      true,
    )
  })
})
