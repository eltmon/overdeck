import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"

import { browserPasswordsUnavailableCopy as COPY_FROM_PACKAGE } from "../index"
import {
  BROWSER_PASSWORD_UNAVAILABLE_REASONS,
  BrowserPasswordsPlatform,
  BrowserPasswordsStatus,
  browserPasskeyPlatformLine,
  browserPasswordReauthUnavailableCopy,
  browserPasswordsUnavailableCopy,
  formatBrowserPasskeyOriginLabel,
  formatBrowserPasskeyRequest,
  resolveBrowserPasskeyExternalUrl,
} from "../browser-passwords"
import { BrowserStreamInput, BrowserViewerOutput } from "../browser-stream"
import { BrowserAutomationEffects, BrowserAutomationStatus } from "../browser-automation"

// PAN-6046: the password and passkey members of the `/ws/browser` unions, the copy helpers and the
// three passkey helpers ported from Orca.

const decodeInput = Schema.decodeUnknownOption(BrowserStreamInput)
const decodeOutput = Schema.decodeUnknownOption(BrowserViewerOutput)
const encodeOutput = Schema.encodeUnknownSync(BrowserViewerOutput)

const PROMPT = {
  promptId: "p1",
  origin: "https://a.test",
  username: "ada",
  mode: "save",
  profileName: "Default",
  expiresAt: "2026-12-07T10:05:00.000Z",
}
const PASSKEY = {
  requestId: "7:1",
  origin: "https://a.test",
  requestedAt: "2026-12-07T10:00:00.000Z",
  platform: "linux",
  held: false,
}

describe("browser-passwords stream inputs", () => {
  it("decodes a passwordFill and rejects it without entryId", () => {
    const fill = { type: "passwordFill", requestId: "r", fieldToken: "t", entryId: "e" }
    expect(Option.getOrNull(decodeInput(fill))).toEqual(fill)
    expect(Option.isSome(decodeInput({ ...fill, fillTicket: "ticket" }))).toBe(true)
    const { entryId: _omit, ...withoutEntry } = fill
    expect(Option.isNone(decodeInput(withoutEntry))).toBe(true)
  })

  it("decodes the save answer, field dismiss and passkey cancel inputs", () => {
    for (const input of [
      { type: "passwordSaveAnswer", promptId: "p1", action: "save", username: "ada" },
      { type: "passwordSaveAnswer", promptId: "p1", action: "never" },
      { type: "passwordSaveAnswer", promptId: "p1", action: "dismiss" },
      { type: "passwordFieldDismiss", fieldToken: "t" },
      { type: "passkeyCancel", requestId: "7:1" },
    ]) {
      expect(Option.getOrNull(decodeInput(input))).toEqual(input)
    }
  })

  it("rejects a bad save action and an over-long username", () => {
    expect(
      Option.isNone(decodeInput({ type: "passwordSaveAnswer", promptId: "p1", action: "keep" })),
    ).toBe(true)
    expect(
      Option.isNone(
        decodeInput({
          type: "passwordSaveAnswer",
          promptId: "p1",
          action: "save",
          username: "u".repeat(1001),
        }),
      ),
    ).toBe(true)
  })
})

describe("browser-passwords viewer outputs", () => {
  it("accepts null passkey and save prompt states", () => {
    expect(Option.isSome(decodeOutput({ type: "passkeyRequest", request: null }))).toBe(true)
    expect(Option.isSome(decodeOutput({ type: "passwordSavePrompt", prompt: null }))).toBe(true)
  })

  it("round-trips every password output", () => {
    for (const output of [
      { type: "passwordSavePrompt", prompt: PROMPT },
      {
        type: "passwordField",
        field: {
          fieldToken: "t",
          role: "password",
          rect: { x: 1, y: 2, width: 100, height: 20 },
          suggestions: [{ entryId: "e", username: "ada", origin: "https://a.test", exactOrigin: true }],
        },
      },
      { type: "passwordField", field: null },
      { type: "passwordFillResult", requestId: "r", ok: true },
      { type: "passwordFillResult", requestId: "r", ok: false, reason: "origin-changed" },
      { type: "passkeyRequest", request: PASSKEY },
    ]) {
      expect(Option.getOrNull(decodeOutput(output))).toEqual(output)
      expect(encodeOutput(output)).toEqual(output)
    }
  })

  it("rejects an unknown fill failure reason", () => {
    expect(
      Option.isNone(decodeOutput({ type: "passwordFillResult", requestId: "r", ok: false, reason: "nope" })),
    ).toBe(true)
  })
})

describe("agent passkey fields", () => {
  it("accepts passkeyRequest on status and effects", () => {
    const passkeyRequest = { origin: "https://a.test", message: "m" }
    const status = { tabId: null, url: null, title: null, loading: false, tabs: [], passkeyRequest }
    expect(Option.isSome(Schema.decodeUnknownOption(BrowserAutomationStatus)(status))).toBe(true)
    const effects = {
      newTabs: [],
      blockedPopups: 0,
      downloads: 0,
      consoleErrors: [],
      dialog: null,
      fileChooser: null,
      loading: false,
      settled: true,
      passkeyRequest: null,
    }
    expect(Option.isSome(Schema.decodeUnknownOption(BrowserAutomationEffects)(effects))).toBe(true)
  })
})

describe("browserPasswordsUnavailableCopy", () => {
  it("names the machine for every reason and is exported from the package", () => {
    for (const reason of BROWSER_PASSWORD_UNAVAILABLE_REASONS) {
      const text = browserPasswordsUnavailableCopy(reason, { machine: "box-7" })
      expect(text.length).toBeGreaterThan(0)
      expect(text).toContain("box-7")
    }
    expect(COPY_FROM_PACKAGE).toBe(browserPasswordsUnavailableCopy)
    expect(browserPasswordReauthUnavailableCopy({ machine: "box-7" })).toContain("box-7")
  })

  it("decodes a status with an unavailable reason", () => {
    const status = {
      availability: { available: false, reason: "keyLost", message: "m" },
      reauthMethod: "unavailable",
      platform: "linux",
      machine: "box-7",
    }
    expect(Option.isSome(Schema.decodeUnknownOption(BrowserPasswordsStatus)(status))).toBe(true)
  })
})

describe("browserPasskeyPlatformLine", () => {
  it("has the approved line for each platform", () => {
    expect(browserPasskeyPlatformLine("linux")).toBe(
      "Passkeys on this machine work with USB security keys only.",
    )
    expect(browserPasskeyPlatformLine("darwin")).toBe("Touch ID passkeys open in your system browser.")
    expect(browserPasskeyPlatformLine("win32")).toBe("Use Windows Hello or a security key.")
    expect(browserPasskeyPlatformLine("other")).toBe("Passkeys may not work in this browser.")
    for (const platform of BrowserPasswordsPlatform.literals) {
      expect(browserPasskeyPlatformLine(platform).length).toBeGreaterThan(0)
    }
  })
})

describe("passkey helpers (Orca)", () => {
  it("resolveBrowserPasskeyExternalUrl keeps a same-origin page URL", () => {
    expect(resolveBrowserPasskeyExternalUrl("https://a.test/login", "https://a.test")).toBe(
      "https://a.test/login",
    )
  })

  it("resolveBrowserPasskeyExternalUrl opens the requesting origin otherwise", () => {
    expect(resolveBrowserPasskeyExternalUrl("https://a.test/login", "https://id.b.test")).toBe(
      "https://id.b.test",
    )
    expect(resolveBrowserPasskeyExternalUrl("about:blank", "https://id.b.test/x")).toBe(
      "https://id.b.test",
    )
    expect(resolveBrowserPasskeyExternalUrl("https://a.test/login", "null")).toBe(
      "https://a.test/login",
    )
    expect(resolveBrowserPasskeyExternalUrl("https://a.test/login", "file:///x")).toBe(
      "https://a.test/login",
    )
  })

  it("formatBrowserPasskeyOriginLabel answers the host of web origins only", () => {
    expect(formatBrowserPasskeyOriginLabel("https://a.test:8443")).toBe("a.test:8443")
    expect(formatBrowserPasskeyOriginLabel("chrome-extension://abc")).toBeNull()
    expect(formatBrowserPasskeyOriginLabel("not a url")).toBeNull()
  })

  it("formatBrowserPasskeyRequest names the origin and the dismiss command", () => {
    const text = formatBrowserPasskeyRequest("https://a.test", "browser_dialog accept:false")
    expect(text).toContain("https://a.test is waiting for a passkey")
    expect(text).toContain("`browser_dialog accept:false`")
  })
})
