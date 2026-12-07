import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"

import { BrowserConsoleInput as BrowserConsoleInputFromPackage } from "../index"
import {
  BROWSER_AGENT_ERROR_STATUS,
  BrowserAutomationEffects,
  BrowserAutomationNetworkEntry,
  BrowserAutomationScreenshotInput,
  BrowserAutomationStatus,
} from "../browser-automation"
import {
  BROWSER_INTERCEPT_BODY_MAX_BYTES,
  BrowserClipboardInput,
  BrowserConsoleInput,
  BrowserCookiesInput,
  BrowserDownloadInput,
  BrowserEmulateInput,
  BrowserInterceptInput,
  BrowserNetworkInput,
  BrowserStorageInput,
} from "../browser-observe"

// PAN-6043: the P7 observe contract decodes its inputs, enforces its limits and adds the D-21 codes.

const decodes = <S extends Schema.Top>(schema: S, input: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(schema as never)(input))

const baseEffects = {
  newTabs: [],
  blockedPopups: 0,
  downloads: 0,
  consoleErrors: [],
  dialog: null,
  fileChooser: null,
  loading: false,
  settled: true,
}

describe("console and network inputs", () => {
  it("is exported from the package index", () => {
    expect(BrowserConsoleInputFromPackage).toBe(BrowserConsoleInput)
  })

  it("caps limit at 200", () => {
    expect(decodes(BrowserConsoleInput, { limit: 201 })).toBe(false)
    expect(decodes(BrowserConsoleInput, { limit: 200 })).toBe(true)
    expect(decodes(BrowserConsoleInput, { limit: 0 })).toBe(false)
    expect(decodes(BrowserNetworkInput, { limit: 201 })).toBe(false)
    expect(decodes(BrowserNetworkInput, { failedOnly: true, resourceType: "XHR" })).toBe(true)
  })

  it("accepts one level or a list", () => {
    expect(decodes(BrowserConsoleInput, { level: "error" })).toBe(true)
    expect(decodes(BrowserConsoleInput, { level: ["error", "warning"] })).toBe(true)
  })

  it("adds resourceType to network entries", () => {
    const entry = { url: "https://x.test/", method: "GET", status: 200, failed: false, timestamp: "t" }
    expect(decodes(BrowserAutomationNetworkEntry, entry)).toBe(true)
    expect(decodes(BrowserAutomationNetworkEntry, { ...entry, resourceType: "Document" })).toBe(true)
  })
})

describe("BrowserInterceptInput", () => {
  it("refuses a rule body longer than 1 MiB", () => {
    const enable = { action: "enable", patterns: ["**/api/*"] }
    expect(decodes(BrowserInterceptInput, { ...enable, rule: { action: "fulfill", body: "x".repeat(BROWSER_INTERCEPT_BODY_MAX_BYTES + 1) } })).toBe(false)
    expect(decodes(BrowserInterceptInput, { ...enable, rule: { action: "fulfill", body: "x".repeat(BROWSER_INTERCEPT_BODY_MAX_BYTES) } })).toBe(true)
  })

  it("defaults enable's patterns and refuses patterns elsewhere", () => {
    expect(decodes(BrowserInterceptInput, { action: "enable" })).toBe(true)
    expect(decodes(BrowserInterceptInput, { action: "enable", ruleId: "r1" })).toBe(false)
    expect(decodes(BrowserInterceptInput, { action: "disable", ruleId: "r1" })).toBe(true)
    expect(decodes(BrowserInterceptInput, { action: "list", patterns: ["*"] })).toBe(false)
  })
})

describe("environment inputs", () => {
  it("needs exactly one of password and passwordFile", () => {
    expect(decodes(BrowserEmulateInput, { credentials: { username: "u", password: "p" } })).toBe(true)
    expect(decodes(BrowserEmulateInput, { credentials: { username: "u", passwordFile: "/s" } })).toBe(true)
    expect(decodes(BrowserEmulateInput, { credentials: { username: "u" } })).toBe(false)
    expect(decodes(BrowserEmulateInput, { credentials: { username: "u", password: "p", passwordFile: "/s" } })).toBe(false)
    expect(decodes(BrowserEmulateInput, { credentials: null })).toBe(true)
  })

  it("caps headers at 20 and checks media values", () => {
    const headers = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`x-h${i}`, "v"]))
    expect(decodes(BrowserEmulateInput, { headers })).toBe(false)
    expect(decodes(BrowserEmulateInput, { headers: {} })).toBe(true)
    expect(decodes(BrowserEmulateInput, { media: { reducedMotion: "reduce", type: null } })).toBe(true)
    expect(decodes(BrowserEmulateInput, { media: { contrast: "high" } })).toBe(false)
    expect(decodes(BrowserEmulateInput, { media: { colorScheme: "dark" } })).toBe(false)
    expect(decodes(BrowserEmulateInput, { geolocation: { latitude: 91, longitude: 0 } })).toBe(false)
  })
})

describe("cookie, storage, clipboard and download inputs", () => {
  it("checks the fields each action needs", () => {
    expect(decodes(BrowserCookiesInput, { action: "set", name: "a" })).toBe(false)
    expect(decodes(BrowserCookiesInput, { action: "delete", name: "a" })).toBe(true)
    expect(decodes(BrowserStorageInput, { area: "local", action: "set", key: "k" })).toBe(false)
    expect(decodes(BrowserStorageInput, { area: "session", action: "get" })).toBe(true)
    expect(decodes(BrowserClipboardInput, { action: "write" })).toBe(false)
    expect(decodes(BrowserClipboardInput, { action: "read", text: "x" })).toBe(false)
    expect(decodes(BrowserDownloadInput, {})).toBe(false)
    expect(decodes(BrowserDownloadInput, { target: { ref: "aria-ref=1-e2" } })).toBe(true)
    expect(decodes(BrowserDownloadInput, { target: { ref: "aria-ref=1-e2" }, downloadId: "d1" })).toBe(false)
    expect(decodes(BrowserDownloadInput, { downloadId: "d1", timeoutMs: 50_001 })).toBe(false)
  })
})

describe("browser-automation additions", () => {
  it("decodes a status with and without downloads and environment", () => {
    const status = { tabId: null, url: null, title: null, loading: false, tabs: [] }
    expect(decodes(BrowserAutomationStatus, status)).toBe(true)
    const environment = {
      offline: true,
      headers: ["x-test"],
      geolocation: null,
      credentials: { origin: "https://x.test" },
      media: null,
      interceptRules: 0,
      capture: null,
      recording: null,
    }
    expect(decodes(BrowserAutomationStatus, { ...status, downloads: [], environment })).toBe(true)
  })

  it("decodes effects with and without blockedPrints", () => {
    expect(decodes(BrowserAutomationEffects, baseEffects)).toBe(true)
    expect(decodes(BrowserAutomationEffects, { ...baseEffects, blockedPrints: 2 })).toBe(true)
  })

  it("accepts fullPage on the screenshot input", () => {
    expect(decodes(BrowserAutomationScreenshotInput, { fullPage: true })).toBe(true)
  })

  it("maps the D-21 error codes to their statuses", () => {
    expect(BROWSER_AGENT_ERROR_STATUS.browser_profile_data_denied).toBe(403)
    expect(BROWSER_AGENT_ERROR_STATUS.browser_write_path_denied).toBe(403)
    expect(BROWSER_AGENT_ERROR_STATUS.browser_secret_path_denied).toBe(403)
    for (const code of [
      "browser_capture_active",
      "browser_capture_not_active",
      "browser_recording_active",
      "browser_recording_not_active",
      "browser_intercept_limit",
    ] as const) {
      expect(BROWSER_AGENT_ERROR_STATUS[code]).toBe(409)
    }
  })
})
