import { describe, expect, it } from "vitest"
import { Schema } from "effect"

import { BrowserTabEvent, BrowserTabSnapshot } from "../browser"
import {
  BROWSER_PROFILE_MAX_COUNT,
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  BROWSER_SITE_PERMISSIONS,
  BrowserProfileBindingScope,
  BrowserProfileId,
  BrowserProfileKind,
  BrowserProfileList,
  BrowserProfileName,
  BrowserSiteSettings,
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  isBuiltInBrowserProfileId,
} from "../browser-profile"

// PAN-6044: browser profile, site-settings and tab site-state contracts.

const p1Snapshot = {
  tabId: "tab-1",
  owner: { kind: "conversation", name: "conv-browser" },
  profileId: "default",
  navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
  lifecycle: { _tag: "Live" },
  canGoBack: false,
  canGoForward: false,
  viewport: { width: 1280, height: 800 },
  hidden: false,
  createdAt: "2026-12-05T00:00:00.000Z",
  updatedAt: "2026-12-05T00:00:01.000Z",
}

const certificateError = {
  url: "https://staging.internal/",
  origin: "https://staging.internal",
  error: "ERR_CERT_AUTHORITY_INVALID",
  code: -202,
  trustable: true,
  reason: null,
  issuer: "CN=Internal CA",
  subject: "CN=staging.internal",
  validFrom: "2026-01-01T00:00:00.000Z",
  validTo: "2027-01-01T00:00:00.000Z",
  fingerprint256: "ab".repeat(32),
  spki256: "A".repeat(43) + "=",
}

const permissionRequest = {
  requestId: "req-1",
  origin: "https://meet.example.com",
  permission: "camera",
  requestedAt: "2026-12-05T00:00:02.000Z",
  platformNote: null,
}

const decodeSnapshot = Schema.decodeUnknownSync(BrowserTabSnapshot)
const decodeEvent = Schema.decodeUnknownSync(BrowserTabEvent)
const decodeId = Schema.decodeUnknownSync(BrowserProfileId)
const decodeName = Schema.decodeUnknownSync(BrowserProfileName)

describe("BrowserTabSnapshot site state", () => {
  it("decodes a P1-shaped snapshot without the new fields", () => {
    const decoded = decodeSnapshot(p1Snapshot)
    expect(decoded.certificateError).toBeUndefined()
    expect(decoded.permissionRequest).toBeUndefined()
  })

  it("decodes a snapshot carrying certificateError and permissionRequest", () => {
    const decoded = decodeSnapshot({ ...p1Snapshot, certificateError, permissionRequest })
    expect(decoded.certificateError?.error).toBe("ERR_CERT_AUTHORITY_INVALID")
    expect(decoded.permissionRequest?.permission).toBe("camera")
  })

  it("rejects a permission request for an unknown permission", () => {
    expect(() =>
      decodeSnapshot({ ...p1Snapshot, permissionRequest: { ...permissionRequest, permission: "midi" } }),
    ).toThrow()
  })
})

describe("BrowserTabEvent siteState", () => {
  const base = {
    tabId: "tab-1",
    createdAt: "2026-12-05T00:00:03.000Z",
    serverEpoch: "epoch-1",
    revision: 7,
  }

  it("decodes a siteState event with both fields null", () => {
    const decoded = decodeEvent({ ...base, type: "siteState", certificateError: null, permissionRequest: null })
    expect(decoded.type).toBe("siteState")
    if (decoded.type !== "siteState") throw new Error("expected siteState")
    expect(decoded.certificateError).toBeNull()
    expect(decoded.permissionRequest).toBeNull()
  })

  it("decodes a siteState event carrying both values", () => {
    const decoded = decodeEvent({ ...base, type: "siteState", certificateError, permissionRequest })
    if (decoded.type !== "siteState") throw new Error("expected siteState")
    expect(decoded.certificateError?.code).toBe(-202)
    expect(decoded.permissionRequest?.requestId).toBe("req-1")
  })

  it("rejects a siteState event that omits the fields", () => {
    expect(() => decodeEvent({ ...base, type: "siteState" })).toThrow()
  })
})

describe("BrowserProfileId and BrowserProfileName", () => {
  it("accepts built-in, user and managed ids", () => {
    expect(decodeId("default")).toBe("default")
    expect(decodeId("p-0a1b2c3d")).toBe("p-0a1b2c3d")
    expect(decodeId("m-issue-PAN-6044")).toBe("m-issue-PAN-6044")
    expect(decodeId("x".repeat(64))).toHaveLength(64)
  })

  it("rejects an id containing a control character", () => {
    expect(() => decodeId("p-1\u0000x")).toThrow()
    expect(() => decodeId("p-1\nx")).toThrow()
  })

  it("rejects an id of 65 characters", () => {
    expect(() => decodeId("x".repeat(65))).toThrow()
  })

  it("rejects an empty or blank id", () => {
    expect(() => decodeId("")).toThrow()
    expect(() => decodeId("   ")).toThrow()
  })

  it("accepts a 48-character name and rejects a 49-character name", () => {
    expect(decodeName("n".repeat(BROWSER_PROFILE_NAME_MAX_LENGTH))).toHaveLength(48)
    expect(() => decodeName("n".repeat(49))).toThrow()
  })
})

describe("profile constants and lists", () => {
  it("exposes the limits and built-in ids", () => {
    expect(BROWSER_PROFILE_NAME_MAX_LENGTH).toBe(48)
    expect(BROWSER_PROFILE_MAX_COUNT).toBe(24)
    expect(DEFAULT_BROWSER_PROFILE_ID).toBe("default")
    expect(INCOGNITO_BROWSER_PROFILE_ID).toBe("incognito")
    expect(isBuiltInBrowserProfileId("incognito")).toBe(true)
    expect(isBuiltInBrowserProfileId("p-0a1b2c3d")).toBe(false)
    expect(BROWSER_SITE_PERMISSIONS).toEqual(["camera", "microphone", "geolocation", "notifications", "clipboard-read"])
  })

  it("decodes every profile kind and rejects t3's incognito kind", () => {
    const decodeKind = Schema.decodeUnknownSync(BrowserProfileKind)
    for (const kind of ["persistent", "ephemeral", "imported", "managed"]) expect(decodeKind(kind)).toBe(kind)
    expect(() => decodeKind("incognito")).toThrow()
  })

  it("decodes each binding scope", () => {
    const decodeScope = Schema.decodeUnknownSync(BrowserProfileBindingScope)
    expect(decodeScope({ kind: "project", projectKey: "overdeck" })).toEqual({ kind: "project", projectKey: "overdeck" })
    expect(decodeScope({ kind: "issue", issueId: "PAN-6044" })).toEqual({ kind: "issue", issueId: "PAN-6044" })
    expect(decodeScope({ kind: "conversation", name: "conv-a" })).toEqual({ kind: "conversation", name: "conv-a" })
    expect(() => decodeScope({ kind: "issue", issueId: "" })).toThrow()
  })

  it("decodes a profile list and site settings", () => {
    const list = Schema.decodeUnknownSync(BrowserProfileList)({
      profiles: [
        {
          id: "default", name: "Default", kind: "persistent", builtIn: true, source: null, owner: null,
          bindings: [], cookies: 12, openTabs: 2, createdAt: null,
        },
        {
          id: "m-project-overdeck", name: "overdeck", kind: "managed", builtIn: false, source: null,
          owner: { kind: "project", projectKey: "overdeck" }, bindings: [], cookies: null, openTabs: 0,
          createdAt: "2026-12-05T00:00:00.000Z",
        },
      ],
      defaultProfileId: "default",
      scope: "project",
      identity: "standard",
      limits: { maxProfiles: 24, nameMaxLength: 48 },
    })
    expect(list.profiles).toHaveLength(2)

    const settings = Schema.decodeUnknownSync(BrowserSiteSettings)({
      profileId: "default",
      permissions: [{ origin: "https://meet.example.com", permission: "camera", decision: "allow", updatedAt: "t" }],
      display: [{ site: "localhost:6006", zoomPercent: 125, appearance: "dark", updatedAt: "t" }],
      certificates: [{
        id: "c-1", origin: "https://staging.internal", error: "ERR_CERT_AUTHORITY_INVALID",
        fingerprint256: "ab".repeat(32), spki256: "A".repeat(43) + "=", issuer: "CN=Internal CA", subject: "CN=staging.internal",
        validTo: null, createdAt: "t",
      }],
    })
    expect(settings.display[0]?.zoomPercent).toBe(125)
  })
})
