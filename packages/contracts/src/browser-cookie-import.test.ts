import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import {
  BrowserCookieImportCheckInput,
  BrowserCookieImportFailureReason,
  browserCookieImportFailureCopy,
} from "./browser-cookie-import"
import * as contracts from "./index"

const decodeCheckInput = Schema.decodeUnknownSync(BrowserCookieImportCheckInput)

describe("browserCookieImportFailureCopy", () => {
  it("returns a non-empty body for every failure reason", () => {
    for (const reason of BrowserCookieImportFailureReason.literals) {
      const { body } = browserCookieImportFailureCopy(reason, { browser: "Chrome" })
      expect(body.length, reason).toBeGreaterThan(0)
    }
  })

  it("titles the quit step with the browser name", () => {
    expect(browserCookieImportFailureCopy("browserRunning", { browser: "Chrome" })).toEqual({
      title: "Close Chrome to import its cookies",
      body: "Chrome locks its cookie file while it runs. Quit Chrome, then check again; you can reopen it when the import is done.",
    })
  })

  it("titles the wait and app-bound blocked steps", () => {
    for (const reason of ["browserRunning", "needsKeychainApproval", "needsFullDiskAccess", "appBoundEncryption"] as const) {
      expect(browserCookieImportFailureCopy(reason, { browser: "Chrome" }).title, reason).not.toBeNull()
    }
    expect(browserCookieImportFailureCopy("readFailed", { browser: "Chrome" }).title).toBeNull()
  })

  it("words the keychain step by platform", () => {
    const linux = browserCookieImportFailureCopy("needsKeychainApproval", { browser: "Chrome", platform: "linux" })
    expect(linux.title?.startsWith("Unlock your keyring")).toBe(true)
    const mac = browserCookieImportFailureCopy("needsKeychainApproval", { browser: "Chrome", platform: "darwin" })
    expect(mac.title?.startsWith("Allow Keychain access")).toBe(true)
    expect(mac.body).toBe('macOS asks whether Overdeck may use "Chrome Safe Storage". Choose Allow, then try again.')
    const windows = browserCookieImportFailureCopy("needsKeychainApproval", { browser: "Edge", platform: "win32" })
    expect(windows.title).toBe("Windows is decrypting Edge's cookies")
  })

  it("substitutes the browser, profile and count", () => {
    expect(browserCookieImportFailureCopy("noCookies", { browser: "Firefox", profile: "default-release" }).body).toBe(
      "Firefox · default-release has no cookies Overdeck can import.",
    )
    expect(browserCookieImportFailureCopy("fileNoValidCookies", { count: 7 }).body).toBe(
      "None of the 7 entries in the file is a cookie Overdeck can import.",
    )
    expect(browserCookieImportFailureCopy("readFailed", {}).body).toBe("The browser's cookie database could not be read.")
  })

  it("explains each kind of policy refusal", () => {
    expect(browserCookieImportFailureCopy("policyDenied", {}).body).toBe(
      "Cookie import is off. Set browser.cookie_import: true in ~/.overdeck/config.yaml to turn it on.",
    )
    expect(browserCookieImportFailureCopy("policyDenied", { organization: "Acme" }).body).toBe(
      "Acme turned off cookie import on this machine.",
    )
    expect(browserCookieImportFailureCopy("policyDenied", { path: "/etc/overdeck/policy.json", detail: "bad JSON" }).body).toBe(
      "Cookie import is off because the policy file /etc/overdeck/policy.json can't be read: bad JSON.",
    )
  })
})

describe("BrowserCookieImportCheckInput", () => {
  it("decodes a browser source and a file", () => {
    expect(decodeCheckInput({ kind: "browser", sourceId: "chrome", profileDirectory: "Default" })).toEqual({
      kind: "browser",
      sourceId: "chrome",
      profileDirectory: "Default",
    })
    expect(decodeCheckInput({ kind: "file", fileName: "c.json", text: "[]" })).toEqual({
      kind: "file",
      fileName: "c.json",
      text: "[]",
    })
  })

  it("rejects any other kind", () => {
    expect(() => decodeCheckInput({ kind: "url" })).toThrow()
  })
})

describe("contracts entry", () => {
  it("re-exports the cookie-import module", () => {
    expect(contracts.BrowserCookieImportSourceList).toBeDefined()
    expect(typeof contracts.browserCookieImportFailureCopy).toBe("function")
  })
})
