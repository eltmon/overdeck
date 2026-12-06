import { describe, expect, it } from "vitest"
import { Schema } from "effect"

import { AGENT_BROWSER_PROFILE_ID, isBuiltInBrowserProfileId } from "../browser-profile"
import {
  BROWSER_TITLE_MAX_LENGTH,
  BrowserHostStatus,
  BrowserTabEvent,
  BrowserTabSnapshot,
  truncateBrowserTitle,
} from "../browser"

// PAN-6037: the browser host's wire contract decodes every tab lifecycle and rejects unknown ones.

function snapshot(tabId: string, lifecycle: unknown) {
  return {
    tabId,
    owner: { kind: "conversation", name: "conv-browser" },
    profileId: "default",
    navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
    lifecycle,
    canGoBack: false,
    canGoForward: false,
    viewport: { width: 1280, height: 800 },
    hidden: false,
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:01.000Z",
  }
}

const LIFECYCLES = [
  { _tag: "Live" },
  { _tag: "Unloaded", reason: "restored" },
  { _tag: "Unloaded", reason: "freed" },
  { _tag: "Crashed", url: "https://example.com/", crashCount: 3 },
  {
    _tag: "Unavailable",
    reason: "engine_not_installed",
    message: "Chromium is not installed.",
    fixCommand: "pan browser setup",
  },
  { _tag: "Unavailable", reason: "launch_failed", message: "Chromium exited." },
]

describe("BrowserTabSnapshot", () => {
  it.each(LIFECYCLES.map((lifecycle, index) => [lifecycle._tag, index, lifecycle] as const))(
    "decodes a %s lifecycle and keeps the tabId",
    (_tag, index, lifecycle) => {
      const tabId = `tab-${index}`
      const decoded = Schema.decodeUnknownSync(BrowserTabSnapshot)(snapshot(tabId, lifecycle))
      expect(decoded.tabId).toBe(tabId)
      expect(decoded.lifecycle).toEqual(lifecycle)
    },
  )

  it("decodes every owner kind and an opener tab", () => {
    for (const owner of [
      { kind: "conversation", name: "conv-browser" },
      { kind: "issue", issueId: "PAN-6037" },
      { kind: "floating" },
    ]) {
      const decoded = Schema.decodeUnknownSync(BrowserTabSnapshot)({
        ...snapshot("tab-owner", { _tag: "Live" }),
        owner,
        openerTabId: "tab-opener",
      })
      expect(decoded.owner).toEqual(owner)
      expect(decoded.openerTabId).toBe("tab-opener")
    }
  })

  it("decodes a snapshot without agent to agent null, and keeps an assigned agent", () => {
    expect(Schema.decodeUnknownSync(BrowserTabSnapshot)(snapshot("tab-old", { _tag: "Live" })).agent).toBeNull()
    const agent = { id: "agent-pan-6042", label: "PAN-6042 · work" }
    const decoded = Schema.decodeUnknownSync(BrowserTabSnapshot)({ ...snapshot("tab-a", { _tag: "Live" }), agent })
    expect(decoded.agent).toEqual(agent)
    expect(() =>
      Schema.decodeUnknownSync(BrowserTabSnapshot)({ ...snapshot("tab-b", { _tag: "Live" }), agent: { id: "", label: "x" } }),
    ).toThrow()
  })

  it("names the agents profile", () => {
    expect(AGENT_BROWSER_PROFILE_ID).toBe("agents")
    expect(isBuiltInBrowserProfileId(AGENT_BROWSER_PROFILE_ID)).toBe(true)
  })

  it("rejects an unknown lifecycle tag", () => {
    expect(() =>
      Schema.decodeUnknownSync(BrowserTabSnapshot)(snapshot("tab-bogus", { _tag: "Bogus" })),
    ).toThrow()
  })

  it("rejects an unknown engine failure reason and an out-of-range viewport", () => {
    expect(() =>
      Schema.decodeUnknownSync(BrowserTabSnapshot)(
        snapshot("tab-x", { _tag: "Unavailable", reason: "gremlins", message: "?" }),
      ),
    ).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(BrowserTabSnapshot)({
        ...snapshot("tab-x", { _tag: "Live" }),
        viewport: { width: 10, height: 800 },
      }),
    ).toThrow()
  })
})

describe("BrowserTabEvent", () => {
  const base = { tabId: "tab-1", createdAt: "t", serverEpoch: "epoch-1", revision: 1 }

  it("decodes each event type", () => {
    const events = [
      { ...base, type: "opened", snapshot: snapshot("tab-1", { _tag: "Live" }) },
      { ...base, type: "navigated", snapshot: snapshot("tab-1", { _tag: "Live" }) },
      { ...base, type: "failed", url: "https://x.test/", title: "", code: -105, description: "ERR_NAME_NOT_RESOLVED" },
      { ...base, type: "closed" },
      { ...base, type: "lifecycle", lifecycle: { _tag: "Unloaded", reason: "freed" } },
      { ...base, type: "popupBlocked", reason: "tab_limit_reached" },
      {
        ...base,
        type: "agent",
        snapshot: { ...snapshot("tab-1", { _tag: "Live" }), agent: { id: "agent-pan-6042", label: "PAN-6042 · work" } },
      },
    ]
    for (const event of events) {
      expect(Schema.decodeUnknownSync(BrowserTabEvent)(event).type).toBe(event.type)
    }
  })

  it("rejects a revision of 0", () => {
    expect(() => Schema.decodeUnknownSync(BrowserTabEvent)({ ...base, revision: 0, type: "closed" })).toThrow()
  })
})

describe("BrowserHostStatus", () => {
  const common = {
    serverEpoch: "epoch-1",
    warnings: ["no_fonts"],
    tabs: { total: 2, live: 1, maxTabs: 32 },
    memorySaver: { enabled: true, idleHours: 4 },
  }

  it("decodes a running engine and a failed one", () => {
    const ok = {
      ...common,
      engine: {
        ok: true,
        provider: "bundled",
        executablePath: "/home/u/.cache/ms-playwright/chromium-1243/chrome-linux/chrome",
        version: null,
        running: false,
        sandbox: true,
      },
    }
    const failed = {
      ...common,
      engine: {
        ok: false,
        reason: "missing_libraries",
        message: "Chromium needs libraries.",
        fixCommand: "sudo pan browser setup",
        libraries: ["libnss3.so"],
      },
    }
    expect(Schema.decodeUnknownSync(BrowserHostStatus)(ok).engine.ok).toBe(true)
    expect(Schema.decodeUnknownSync(BrowserHostStatus)(failed).engine.ok).toBe(false)
  })
})

describe("truncateBrowserTitle", () => {
  it("caps titles at the schema length without splitting a surrogate pair", () => {
    expect(truncateBrowserTitle("a".repeat(600))).toHaveLength(BROWSER_TITLE_MAX_LENGTH)
    const title = `${"a".repeat(BROWSER_TITLE_MAX_LENGTH - 1)}😀`
    expect(truncateBrowserTitle(title)).toBe("a".repeat(BROWSER_TITLE_MAX_LENGTH - 1))
  })
})
