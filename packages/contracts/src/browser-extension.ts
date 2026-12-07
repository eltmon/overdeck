// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/extensions/browser-extension-webstore.ts @ de3f42867ac412d2f819a023a62149933c69a937
//
// PAN-6048 (browser epic PAN-6035, pillar P12): contracts of Manifest V3 Chrome extensions in
// browser profiles. Installs are machine-wide; each profile has its own on/off state, pins and
// optional-permission grants. Ported: Orca's Web Store input parser (`parseChromeWebStoreExtensionInput`,
// `isChromeWebStoreUrl`, `CHROME_WEB_STORE_ORIGIN`), kept as is; Orca's `isChromeExtensionId` becomes the
// `BROWSER_EXTENSION_ID_PATTERN` here. Orca's IPC channel names and its install-prompt types are not
// ported: Overdeck's prompts travel as `/ws/browser` outputs (browser-stream.ts).
import { Schema } from "effect"
import { BrowserProfileId } from "./browser-profile"

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

// ── Ids and limits ────────────────────────────────────────────────────────

/** Chromium's 32-letter extension id (letters `a`–`p`). */
export const BROWSER_EXTENSION_ID_PATTERN = /^[a-p]{32}$/

export const BrowserExtensionId = Schema.String.check(Schema.isPattern(BROWSER_EXTENSION_ID_PATTERN))
export type BrowserExtensionId = typeof BrowserExtensionId.Type

export function isBrowserExtensionId(value: unknown): value is BrowserExtensionId {
  return typeof value === "string" && BROWSER_EXTENSION_ID_PATTERN.test(value)
}

export const BROWSER_EXTENSION_LIMITS = {
  /** Installed extensions on one machine. */
  maxInstalled: 100,
  maxArchiveEntries: 20_000,
  maxUnpackedBytes: 512 * 1024 * 1024,
  maxCrxBytes: 256 * 1024 * 1024,
  /** Smallest popup width or height, in CSS px (Chrome's minimum). */
  popupMin: 25,
  popupMaxWidth: 800,
  popupMaxHeight: 600,
  sidePanelDefault: 360,
  sidePanelMin: 280,
  sidePanelMax: 640,
  iconDataUrlMaxBytes: 131_072,
  /** Largest worker-shim console event the host accepts. */
  eventMaxBytes: 65_536,
  /** Web Store update check interval: 5 h. */
  updateIntervalMs: 18_000_000,
  /** First Web Store update check after the engine starts. */
  firstUpdateDelayMs: 60_000,
} as const

/** `GET /ws/browser-extension` close codes (§5.10 of the PRD). */
export const BROWSER_EXTENSION_SURFACE_CLOSE = {
  revoked: 4401,
  notController: 4403,
  gone: 4404,
} as const

// ── Installed extensions ──────────────────────────────────────────────────

export const BrowserExtensionSource = Schema.Literals(["webstore", "unpacked"])
export type BrowserExtensionSource = typeof BrowserExtensionSource.Type

/** Features Overdeck's browser cannot give an extension; flagged at install and in Settings. */
export const BrowserExtensionUnsupportedFeature = Schema.Literals(["identity"])
export type BrowserExtensionUnsupportedFeature = typeof BrowserExtensionUnsupportedFeature.Type

/** One installed extension, from its current pristine folder. */
export const BrowserExtensionInstalled = Schema.Struct({
  id: BrowserExtensionId,
  name: NonEmptyString,
  version: NonEmptyString,
  source: BrowserExtensionSource,
  /** The folder an unpacked extension was loaded from; null for Web Store installs. */
  sourcePath: Schema.NullOr(Schema.String),
  description: Schema.String,
  /** Path of the toolbar icon inside the extension folder, relative. */
  iconPath: Schema.NullOr(Schema.String),
  permissions: Schema.Array(Schema.String),
  hostPermissions: Schema.Array(Schema.String),
  optionalPermissions: Schema.Array(Schema.String),
  optionalHostPermissions: Schema.Array(Schema.String),
  optionsPage: Schema.NullOr(Schema.String),
  popupPage: Schema.NullOr(Schema.String),
  sidePanelPage: Schema.NullOr(Schema.String),
  hasWorker: Schema.Boolean,
  nativeMessaging: Schema.Boolean,
  unsupported: Schema.Array(BrowserExtensionUnsupportedFeature),
  /** Epoch ms. */
  installedAt: NonNegativeInt,
  /** Epoch ms. */
  updatedAt: NonNegativeInt,
})
export type BrowserExtensionInstalled = typeof BrowserExtensionInstalled.Type

/** Optional permissions a person granted in one profile (D-10). */
export const BrowserExtensionGrants = Schema.Struct({
  permissions: Schema.Array(Schema.String),
  hostPermissions: Schema.Array(Schema.String),
})
export type BrowserExtensionGrants = typeof BrowserExtensionGrants.Type

/** One extension in one profile. */
export const BrowserExtensionProfileState = Schema.Struct({
  extensionId: BrowserExtensionId,
  profileId: BrowserProfileId,
  enabled: Schema.Boolean,
  pinned: Schema.Boolean,
  granted: BrowserExtensionGrants,
})
export type BrowserExtensionProfileState = typeof BrowserExtensionProfileState.Type

/** A Web Store update that asks for more access; it waits for **Review access**. */
export const BrowserExtensionHeldUpdate = Schema.Struct({
  version: NonEmptyString,
  newWarnings: Schema.Array(Schema.String),
})
export type BrowserExtensionHeldUpdate = typeof BrowserExtensionHeldUpdate.Type

export const BrowserExtensionNativeHost = Schema.Struct({
  name: NonEmptyString,
  found: Schema.Boolean,
})
export type BrowserExtensionNativeHost = typeof BrowserExtensionNativeHost.Type

/** An installed extension as Settings lists it. */
export const BrowserExtensionView = Schema.Struct({
  ...BrowserExtensionInstalled.fields,
  profiles: Schema.Array(BrowserExtensionProfileState),
  heldUpdate: Schema.NullOr(BrowserExtensionHeldUpdate),
  nativeHosts: Schema.Array(BrowserExtensionNativeHost),
  /** Why native messaging is unavailable on this platform (Windows, CP-12B), or null. */
  nativeHostsMessage: Schema.NullOr(Schema.String),
})
export type BrowserExtensionView = typeof BrowserExtensionView.Type

/**
 * Extension state of one profile's open partition: `loaded` (extensions run), `off` (the switch
 * or the policy turned them off), `ineligible` (Incognito, Agents or a shared context) or
 * `unsupported` (the engine refused the manager extension, D-25).
 */
export const BrowserExtensionPartitionState = Schema.Literals(["loaded", "off", "ineligible", "unsupported"])
export type BrowserExtensionPartitionState = typeof BrowserExtensionPartitionState.Type

export const BrowserExtensionsStatus = Schema.Struct({
  /** The effective `browser.extensions` switch after the managed policy. */
  enabled: Schema.Boolean,
  policy: Schema.Struct({
    locked: Schema.Boolean,
    message: Schema.NullOr(Schema.String),
  }),
  partitions: Schema.Array(
    Schema.Struct({
      profileId: BrowserProfileId,
      state: BrowserExtensionPartitionState,
      message: Schema.NullOr(Schema.String),
    }),
  ),
})
export type BrowserExtensionsStatus = typeof BrowserExtensionsStatus.Type

/** `GET /api/browser/extensions`. */
export const BrowserExtensionList = Schema.Struct({
  status: BrowserExtensionsStatus,
  extensions: Schema.Array(BrowserExtensionView),
})
export type BrowserExtensionList = typeof BrowserExtensionList.Type

/** The content of the install prompt; `previewId` names the staged copy `POST /api/browser/extensions` installs. */
export const BrowserExtensionInstallPreview = Schema.Struct({
  previewId: NonEmptyString,
  id: BrowserExtensionId,
  name: NonEmptyString,
  version: NonEmptyString,
  iconDataUrl: Schema.NullOr(Schema.String),
  /** Plain-language permission warnings, Chrome's wording. */
  warnings: Schema.Array(Schema.String),
  /** Sites the extension can read and change. */
  hostAccess: Schema.Array(Schema.String),
  unsupported: Schema.Array(BrowserExtensionUnsupportedFeature),
  source: BrowserExtensionSource,
})
export type BrowserExtensionInstallPreview = typeof BrowserExtensionInstallPreview.Type

// ── Toolbar and menus ─────────────────────────────────────────────────────

export const BrowserExtensionCommand = Schema.Struct({
  name: Schema.String,
  /** Null when no shortcut is set. */
  shortcut: Schema.NullOr(Schema.String),
  description: Schema.String,
})
export type BrowserExtensionCommand = typeof BrowserExtensionCommand.Type

/** One extension in the pane's toolbar and Extensions menu. */
export const BrowserExtensionToolbarItem = Schema.Struct({
  extensionId: BrowserExtensionId,
  name: NonEmptyString,
  iconUrl: Schema.NullOr(Schema.String),
  /** The action title (tooltip). */
  title: Schema.String,
  badgeText: Schema.String,
  badgeColor: Schema.NullOr(Schema.String),
  /** The action is enabled for the shown tab. */
  enabled: Schema.Boolean,
  hasPopup: Schema.Boolean,
  pinned: Schema.Boolean,
  sidePanel: Schema.Boolean,
  options: Schema.Boolean,
  commands: Schema.Array(BrowserExtensionCommand),
})
export type BrowserExtensionToolbarItem = typeof BrowserExtensionToolbarItem.Type

/** One `chrome.contextMenus` item an extension added to the page context menu. */
export const BrowserExtensionMenuItem = Schema.Struct({
  extensionId: BrowserExtensionId,
  itemId: Schema.String,
  title: Schema.String,
  type: Schema.Literals(["normal", "checkbox", "radio", "separator"]),
  checked: Schema.Boolean,
  enabled: Schema.Boolean,
  parentId: Schema.NullOr(Schema.String),
})
export type BrowserExtensionMenuItem = typeof BrowserExtensionMenuItem.Type

// ── Failures ──────────────────────────────────────────────────────────────

export const BrowserExtensionFailure = Schema.Literals([
  "invalid_input",
  "not_found",
  "manifest_invalid",
  "mv2_unsupported",
  "crx_invalid",
  "crx_signature",
  "archive_unsafe",
  "archive_too_large",
  "download_failed",
  "store_unavailable",
  "already_installed",
  "extensions_off",
  "policy_denied",
  "profile_ineligible",
  "engine_unsupported",
  "load_failed",
  "limit_reached",
  "request_not_pending",
  "extension_page",
  "agent_refused",
])
export type BrowserExtensionFailure = typeof BrowserExtensionFailure.Type

const withDetail = (text: string, detail: string | undefined): string => {
  const trimmed = detail?.trim()
  return trimmed ? `${text} ${trimmed}` : text
}

/** The approved text for a failure; `detail` (a Chromium or parser message) is appended when given. */
export function browserExtensionFailureCopy(code: BrowserExtensionFailure, detail?: string): string {
  switch (code) {
    case "invalid_input":
      return withDetail("That is not a Chrome Web Store link or a 32-letter extension id.", detail)
    case "not_found":
      return withDetail("Overdeck has no installed extension with that id.", detail)
    case "manifest_invalid":
      return withDetail("The extension's manifest.json is missing or invalid.", detail)
    case "mv2_unsupported":
      return withDetail(
        "Overdeck supports Manifest V3 extensions only. This extension uses Manifest V2, which Chrome no longer runs.",
        detail,
      )
    case "crx_invalid":
      return withDetail("The downloaded file is not a valid Chrome extension package (CRX3).", detail)
    case "crx_signature":
      return withDetail("The extension package's signature does not match its contents, so Overdeck did not install it.", detail)
    case "archive_unsafe":
      return withDetail("The extension package contains a file path outside its folder, so Overdeck did not install it.", detail)
    case "archive_too_large":
      return withDetail(
        `The extension is too large: Overdeck accepts at most ${BROWSER_EXTENSION_LIMITS.maxArchiveEntries.toLocaleString("en-US")} files and ${BROWSER_EXTENSION_LIMITS.maxUnpackedBytes / (1024 * 1024)} MiB.`,
        detail,
      )
    case "download_failed":
      return withDetail("The extension could not be downloaded from the Chrome Web Store.", detail)
    case "store_unavailable":
      return withDetail("The Chrome Web Store did not answer. Check the network connection and try again.", detail)
    case "already_installed":
      return withDetail("This extension is already installed.", detail)
    case "extensions_off":
      return withDetail("Browser extensions are turned off. Turn them on in Settings → Browser → Extensions.", detail)
    case "policy_denied":
      return withDetail("A managed policy turns browser extensions off on this machine.", detail)
    case "profile_ineligible":
      return withDetail("Extensions do not run in Incognito, in the Agents profile or in shared browser contexts.", detail)
    case "engine_unsupported":
      return `This browser engine cannot load extensions: ${detail?.trim() || "unknown error"}. Set browser.engine: bundled to use extensions.`
    case "load_failed":
      return withDetail("Chromium could not load the extension.", detail)
    case "limit_reached":
      return withDetail(
        `Overdeck holds at most ${BROWSER_EXTENSION_LIMITS.maxInstalled} extensions. Remove one to install another.`,
        detail,
      )
    case "request_not_pending":
      return withDetail("That request was already answered or has expired.", detail)
    case "extension_page":
      return withDetail("Agents cannot act on extension pages (chrome-extension://).", detail)
    case "agent_refused":
      return withDetail("Only a person can install, turn on, update or grant access to an extension.", detail)
  }
}

// ── Chrome Web Store (ported from Orca) ───────────────────────────────────

/** Exact origin only: a prefix match would hand install rights to look-alike hosts. */
export const CHROME_WEB_STORE_ORIGIN = "https://chromewebstore.google.com"

export function isChromeWebStoreUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).origin === CHROME_WEB_STORE_ORIGIN
  } catch {
    return false
  }
}

const STORE_HOSTS = new Set(["chromewebstore.google.com", "chrome.google.com"])

/** A store detail link (current or legacy host) or a bare extension id → the id, else null. */
export function parseChromeWebStoreExtensionInput(input: string): string | null {
  const trimmed = input.trim()
  if (isBrowserExtensionId(trimmed.toLowerCase())) {
    return trimmed.toLowerCase()
  }
  let url: URL
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (url.protocol !== "https:" || !STORE_HOSTS.has(url.hostname) || url.username || url.port) {
    return null
  }
  const segments = url.pathname.split("/").filter(Boolean)
  const detailIndex = segments.indexOf("detail")
  if (detailIndex === -1) {
    return null
  }
  // `/detail/<slug>/<id>` or `/detail/<id>`; legacy adds a `/webstore` prefix.
  const candidates = segments.slice(detailIndex + 1, detailIndex + 3)
  return candidates.find((segment) => isBrowserExtensionId(segment)) ?? null
}
