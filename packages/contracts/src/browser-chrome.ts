// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/shared/src/previewViewport.ts @ 797fc4471c1cffa7e78329e5451d072d374ff737
// upstream: packages/shared/src/preview.ts @ 797fc4471c1cffa7e78329e5451d072d374ff737
// upstream: packages/shared/src/hostClassification.ts @ 797fc4471c1cffa7e78329e5451d072d374ff737
// upstream: packages/contracts/src/settings.ts @ 797fc4471c1cffa7e78329e5451d072d374ff737
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/guest-lifecycle/browser-viewport-presets.ts @ c74bba1b32dcd616da65d19526589d3d52e2afdb
//
// PAN-6039 (browser epic PAN-6035, pillar P3): the browser chrome's shared
// types and pure helpers, used by the host and the pane. Ported: t3code's
// device preset table and its native-orientation swap (`resolvePreviewViewport`),
// the search engines and templates (`BrowserSearchEngine`, `isValidSearchUrlTemplate`,
// `resolveSearchUrlTemplate`), and the address-bar rules (`resolveAddressBarInput`
// with `normalizePreviewUrl` and the host classification it needs); Orca's
// desktop widths. Adaptations (PRD §6.3):
// - Orca's `laptop` (1024×768) and `laptop-l` (1440×900) become `laptop-small`
//   and `laptop`; all three Orca rows get t3code's `category` and `detail`.
// - A preset setting carries `presetId` + `orientation`, not a size;
//   `fixedViewportSize` derives the size (the ids and the setting schema live in
//   browser.ts because the tab snapshot carries them).
// - `resolveSearchUrlTemplate` reads `{ searchEngine, customSearchUrl }`
//   (BrowserGeneralSettings) instead of t3code's `browser*` settings keys.
// - `resolveAddressInput` never throws: input upstream refuses (non-web schemes,
//   unparsable text) is searched instead, so it can never yield a `javascript:`,
//   `data:`, `file:` or `mailto:` URL. A `?` prefix forces a search (Orca), an
//   `about:` URL is returned as a URL, and blank input resolves to `about:blank`.
// - The server's `src/lib/browser/preview-url.ts` keeps its own throwing copy of
//   `normalizePreviewUrl`; this package cannot import server code.
import { Schema } from "effect"

import {
  BROWSER_URL_MAX_LENGTH,
  BrowserViewportSetting,
  type BrowserTabOwner,
  type BrowserViewportPresetId,
  type BrowserViewportSize,
} from "./browser"
import { BROWSER_ZOOM_PERCENTS, BrowserAppearance } from "./browser-profile"

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Url = NonEmptyString.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH))

// ── Limits ────────────────────────────────────────────────────────────────

export const BROWSER_OMNIBOX_MAX_SUGGESTIONS = 8
export const BROWSER_DOWNLOADS_PER_TAB = 20
export const BROWSER_FIND_MAX_MATCHES = 1_000
/** Longest find query. */
export const BROWSER_FIND_MAX_TEXT = 1_000
/** Most selected characters a `contextMenu` output carries. */
export const BROWSER_CONTEXT_MENU_SELECTION_MAX = 2_000
export const BROWSER_DROP_MAX_FILES = 20
export const BROWSER_DROP_MAX_BYTES = 100 * 1024 * 1024
export const BROWSER_CLIPBOARD_MAX_TEXT = 1_000_000
export const BROWSER_CLIPBOARD_MAX_IMAGE_BYTES = 10 * 1024 * 1024

// ── Viewport presets (t3code previewViewport.ts + Orca) ───────────────────

export type BrowserViewportPresetCategory = "Desktop" | "Tablet" | "Phone"

export interface BrowserViewportPreset {
  readonly id: BrowserViewportPresetId
  readonly label: string
  readonly category: BrowserViewportPresetCategory
  readonly detail: string
  readonly width: number
  readonly height: number
}

type BrowserViewportPresetDefinition = Omit<BrowserViewportPreset, "id">

// Chromium EmulatedDevices.ts CSS viewport sizes in Chrome DevTools default-device order,
// then Orca's desktop widths.
const BROWSER_VIEWPORT_PRESET_DEFINITIONS = {
  "iphone-se": { label: "iPhone SE", category: "Phone", detail: "375 × 667", width: 375, height: 667 },
  "iphone-xr": { label: "iPhone XR", category: "Phone", detail: "414 × 896", width: 414, height: 896 },
  "iphone-12-pro": {
    label: "iPhone 12 Pro",
    category: "Phone",
    detail: "390 × 844",
    width: 390,
    height: 844,
  },
  "iphone-14-pro-max": {
    label: "iPhone 14 Pro Max",
    category: "Phone",
    detail: "430 × 932",
    width: 430,
    height: 932,
  },
  "pixel-7": { label: "Pixel 7", category: "Phone", detail: "412 × 915", width: 412, height: 915 },
  "samsung-galaxy-s8-plus": {
    label: "Samsung Galaxy S8+",
    category: "Phone",
    detail: "360 × 740",
    width: 360,
    height: 740,
  },
  "samsung-galaxy-s20-ultra": {
    label: "Samsung Galaxy S20 Ultra",
    category: "Phone",
    detail: "412 × 915",
    width: 412,
    height: 915,
  },
  "ipad-mini": { label: "iPad Mini", category: "Tablet", detail: "768 × 1024", width: 768, height: 1024 },
  "ipad-air": { label: "iPad Air", category: "Tablet", detail: "820 × 1180", width: 820, height: 1180 },
  "ipad-pro": { label: "iPad Pro", category: "Tablet", detail: "1024 × 1366", width: 1024, height: 1366 },
  "surface-pro-7": {
    label: "Surface Pro 7",
    category: "Tablet",
    detail: "912 × 1368",
    width: 912,
    height: 1368,
  },
  "surface-duo": { label: "Surface Duo", category: "Phone", detail: "540 × 720", width: 540, height: 720 },
  "galaxy-z-fold-5": {
    label: "Galaxy Z Fold 5",
    category: "Phone",
    detail: "344 × 882",
    width: 344,
    height: 882,
  },
  "asus-zenbook-fold": {
    label: "Asus Zenbook Fold",
    category: "Tablet",
    detail: "853 × 1280",
    width: 853,
    height: 1280,
  },
  "samsung-galaxy-a51-71": {
    label: "Samsung Galaxy A51/71",
    category: "Phone",
    detail: "412 × 914",
    width: 412,
    height: 914,
  },
  "nest-hub": { label: "Nest Hub", category: "Tablet", detail: "1024 × 600", width: 1024, height: 600 },
  "nest-hub-max": {
    label: "Nest Hub Max",
    category: "Tablet",
    detail: "1280 × 800",
    width: 1280,
    height: 800,
  },
  laptop: { label: "Laptop", category: "Desktop", detail: "1440 × 900", width: 1440, height: 900 },
  "laptop-small": {
    label: "Small laptop",
    category: "Desktop",
    detail: "1024 × 768",
    width: 1024,
    height: 768,
  },
  desktop: { label: "Desktop", category: "Desktop", detail: "1920 × 1080", width: 1920, height: 1080 },
} as const satisfies Record<BrowserViewportPresetId, BrowserViewportPresetDefinition>

export const BROWSER_VIEWPORT_PRESETS: ReadonlyArray<BrowserViewportPreset> = (
  Object.keys(BROWSER_VIEWPORT_PRESET_DEFINITIONS) as BrowserViewportPresetId[]
).map((id) => ({ id, ...BROWSER_VIEWPORT_PRESET_DEFINITIONS[id] }))

export const FILL_BROWSER_VIEWPORT = { _tag: "Fill" } as const satisfies BrowserViewportSetting

/**
 * The fixed page size a setting asks for, or null for `Fill` (the controller's pane decides).
 * A preset swaps its sides only when the asked orientation differs from its native one
 * (Nest Hub is natively landscape).
 */
export function fixedViewportSize(setting: BrowserViewportSetting): BrowserViewportSize | null {
  switch (setting._tag) {
    case "Fill":
      return null
    case "Freeform":
      return { width: setting.width, height: setting.height }
    case "Preset": {
      const preset = BROWSER_VIEWPORT_PRESET_DEFINITIONS[setting.presetId]
      const nativePortrait = preset.height >= preset.width
      const landscape = setting.orientation === "landscape"
      const swap = landscape === nativePortrait
      return swap
        ? { width: preset.height, height: preset.width }
        : { width: preset.width, height: preset.height }
    }
  }
}

// ── Search engines (t3code settings.ts + preview.ts) ──────────────────────

export const BrowserSearchEngine = Schema.Literals([
  "duckduckgo",
  "google",
  "bing",
  "brave",
  "kagi",
  "ecosia",
  "custom",
])
export type BrowserSearchEngine = typeof BrowserSearchEngine.Type
export const DEFAULT_BROWSER_SEARCH_ENGINE: BrowserSearchEngine = "duckduckgo"

/** Address bar search URL templates; `%s` is replaced with the encoded query. */
export const BROWSER_SEARCH_URL_TEMPLATES = {
  duckduckgo: "https://duckduckgo.com/?q=%s",
  google: "https://www.google.com/search?q=%s",
  bing: "https://www.bing.com/search?q=%s",
  brave: "https://search.brave.com/search?q=%s",
  kagi: "https://kagi.com/search?q=%s",
  ecosia: "https://www.ecosia.org/search?q=%s",
} as const satisfies Record<Exclude<BrowserSearchEngine, "custom">, string>

function fillSearchUrlTemplate(template: string, query: string): string {
  return template.replaceAll("%s", encodeURIComponent(query))
}

/**
 * Whether a custom search URL is an http(s) URL with `%s` where the query goes.
 * `%s` in the host or credentials is rejected: the query would never reach a
 * search page, and a query with spaces would make the host unreachable.
 */
export function isValidSearchUrlTemplate(template: string): boolean {
  if (!template.includes("%s")) return false
  try {
    // Two queries land on different authorities only when `%s` sits before the path.
    const authority = (url: URL) => `${url.username}:${url.password}@${url.host}`
    const url = new URL(fillSearchUrlTemplate(template, "a"))
    const other = new URL(fillSearchUrlTemplate(template, "b"))
    return (url.protocol === "http:" || url.protocol === "https:") && authority(url) === authority(other)
  } catch {
    return false
  }
}

/**
 * The search URL template for the chosen engine. An unusable custom template
 * falls back to DuckDuckGo so a query typed in the address bar always searches.
 */
export function resolveSearchUrlTemplate(settings: {
  readonly searchEngine: BrowserSearchEngine
  readonly customSearchUrl: string
}): string {
  if (settings.searchEngine !== "custom") return BROWSER_SEARCH_URL_TEMPLATES[settings.searchEngine]
  const custom = settings.customSearchUrl.trim()
  return isValidSearchUrlTemplate(custom) ? custom : BROWSER_SEARCH_URL_TEMPLATES.duckduckgo
}

// ── Address input (t3code preview.ts + hostClassification.ts) ──────────────

const normalizeHostname = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/u, "")

const isLocalLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHostname(host)
  if (normalized === "localhost" || normalized === "::1") return true
  const parts = normalized.split(".").map(Number)
  return (
    parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) &&
    parts[0] === 127
  )
}

const isWildcardHost = (host: string): boolean => host === "0.0.0.0" || host === "::" || host === "[::]"

const LOOPBACK_PREFIX_PATTERN = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::|\/|$)/i
const ADDRESS_HOST_PATTERN = /^(?:localhost\.?|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\])$/i
const BARE_HOST_PORT_PATTERN = /^[^/?#:@]+:\d+(?:[/?#]|$)/
const URL_SCHEME_WITH_AUTHORITY_PATTERN = /^(?:[a-z][a-z\d+.-]*:\/\/|https?:\/)/i
const PROTOCOL_RELATIVE_AUTHORITY_PATTERN = /^\/\/[^/?#\\\s]/
const KNOWN_NON_WEB_SCHEMES: ReadonlySet<string> = new Set([
  "about:",
  "blob:",
  "chrome:",
  "data:",
  "file:",
  "ftp:",
  "javascript:",
  "mailto:",
  "sms:",
  "ssh:",
  "tel:",
  "view-source:",
  "ws:",
  "wss:",
])

function addressProtocol(rawUrl: string): string | undefined {
  return /^([A-Za-z][A-Za-z\d+.-]*):/.exec(rawUrl)?.[1]?.toLowerCase().concat(":")
}

/** upstream `normalizePreviewUrl`, returning null where it throws. */
function normalizeAddressUrl(trimmed: string): string | null {
  if (trimmed.length === 0) return null
  const explicitProtocol = addressProtocol(trimmed)
  if (explicitProtocol !== undefined && KNOWN_NON_WEB_SCHEMES.has(explicitProtocol)) return null
  const useHttp = LOOPBACK_PREFIX_PATTERN.test(trimmed)
  const hasExplicitScheme =
    URL_SCHEME_WITH_AUTHORITY_PATTERN.test(trimmed) ||
    ((explicitProtocol === "http:" || explicitProtocol === "https:") && !BARE_HOST_PORT_PATTERN.test(trimmed))
  const candidate = hasExplicitScheme ? trimmed : `${useHttp ? "http" : "https"}://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
  // RFC 6761 keeps every *.localhost name on loopback, and Chromium resolves them there.
  const loopback =
    isLocalLoopbackHost(parsed.hostname) ||
    isWildcardHost(parsed.hostname) ||
    normalizeHostname(parsed.hostname).endsWith(".localhost")
  // Re-parse rather than swap the protocol so an explicit :443 survives as a non-default HTTP port.
  if (!hasExplicitScheme && !useHttp && loopback) {
    try {
      return new URL(`http://${trimmed}`).href
    } catch {
      return null
    }
  }
  return parsed.href
}

/** upstream `resolveAddressBarInput`'s URL branch: the URL the text means, or null to search. */
function addressUrl(trimmed: string): string | null {
  if (URL_SCHEME_WITH_AUTHORITY_PATTERN.test(trimmed)) return normalizeAddressUrl(trimmed)
  const protocolRelative = PROTOCOL_RELATIVE_AUTHORITY_PATTERN.test(trimmed)
  const address = protocolRelative ? trimmed.slice(2) : trimmed
  if (/\s/.test(address)) {
    // Text with spaces is a search unless it starts with localhost or an IP address, a port and a
    // path. A bare IP is not enough ("10.0.0.0/8 vs 172.16.0.0/12"), nor a port ("16:9/4:3 ratio").
    const [, host] = /^([^/?#:@]+|\[[^/?#@]+\]):\d+\//.exec(address) ?? []
    return host !== undefined && ADDRESS_HOST_PATTERN.test(host) ? normalizeAddressUrl(trimmed) : null
  }
  // Reject explicit schemes before URL normalization can misread mailto as bare-host credentials.
  const protocol = addressProtocol(trimmed)
  if (
    protocol !== undefined &&
    (KNOWN_NON_WEB_SCHEMES.has(protocol) || !BARE_HOST_PORT_PATTERN.test(trimmed))
  ) {
    return protocol === "http:" || protocol === "https:" ? normalizeAddressUrl(trimmed) : null
  }
  const authority = address.split(/[/?#]/, 1)[0] ?? ""
  const host = authority.replace(/^[^@]*@/, "").replace(/:\d+$/, "")
  const hasPort = host.length < authority.replace(/^[^@]*@/, "").length
  if (hasPort || ADDRESS_HOST_PATTERN.test(host) || /^[^.]+(?:\.[^.]+)+\.?$/.test(host)) {
    return normalizeAddressUrl(trimmed)
  }
  return null
}

export interface BrowserAddressResolution {
  /** PAN-6052: `document` is a local file as a `file:///` address, opened through the tab routes. */
  readonly kind: "url" | "search" | "document"
  readonly url: string
}

/**
 * A `file:///` address of a local path: `file://` input, or a POSIX absolute or Windows drive path
 * ending in .html, .htm, .pdf or .svg; else null.
 */
export function documentAddressForInput(text: string): string | null {
  if (/^file:\/\//i.test(text)) {
    try {
      const parsed = new URL(text)
      return parsed.protocol === "file:" ? parsed.href : null
    } catch {
      return null
    }
  }
  // A bare path is a document only with a document extension, so `/r/programming` stays a search.
  if (!/\.(?:html?|pdf|svg)$/i.test(text)) return null
  const encode = (segments: readonly string[]) => segments.map((segment) => encodeURIComponent(segment)).join("/")
  if (/^\/(?!\/)/.test(text)) return `file://${encode(text.split("/"))}`
  const drive = /^([a-zA-Z]):[\\/](.*)$/.exec(text)
  if (drive) return `file:///${drive[1]!.toUpperCase()}:/${encode(drive[2]!.split(/[\\/]/))}`
  return null
}

/**
 * What the omnibox opens for typed text: a URL (schemeless hosts get `http` on loopback and
 * `https` elsewhere), a local document (PAN-6052: `file://`, `/abs/path`, `C:\\path`) or a search
 * with `searchUrlTemplate`. `?` forces a search.
 */
export function resolveAddressInput(
  text: string,
  searchUrlTemplate: string = BROWSER_SEARCH_URL_TEMPLATES.duckduckgo,
): BrowserAddressResolution {
  const trimmed = text.trim()
  if (trimmed.startsWith("?")) {
    const query = trimmed.slice(1).trim()
    return query.length === 0
      ? { kind: "url", url: "about:blank" }
      : { kind: "search", url: fillSearchUrlTemplate(searchUrlTemplate, query) }
  }
  if (trimmed.length === 0) return { kind: "url", url: "about:blank" }
  // PAN-6052: a local file path or file:// address opens as a document.
  const document = documentAddressForInput(trimmed)
  if (document !== null) return { kind: "document", url: document }
  if (/^about:/i.test(trimmed) && !/\s/.test(trimmed)) {
    try {
      return { kind: "url", url: new URL(trimmed).href }
    } catch {
      // Not a URL after all: search it.
    }
  }
  const url = addressUrl(trimmed)
  return url === null
    ? { kind: "search", url: fillSearchUrlTemplate(searchUrlTemplate, trimmed) }
    : { kind: "url", url }
}

// ── Owners ────────────────────────────────────────────────────────────────

/** D-18: same kind and key; two floating owners match iff their `group` values are equal (absent = absent). */
export function sameBrowserTabOwner(a: BrowserTabOwner, b: BrowserTabOwner): boolean {
  switch (a.kind) {
    case "conversation":
      return b.kind === "conversation" && a.name === b.name
    case "issue":
      return b.kind === "issue" && a.issueId === b.issueId
    case "floating":
      return b.kind === "floating" && (a.group ?? null) === (b.group ?? null)
  }
}

// ── History ───────────────────────────────────────────────────────────────

export const BrowserHistoryEntry = Schema.Struct({
  entryId: NonEmptyString,
  url: Url,
  title: Schema.String,
  /** null: a floating tab's visit, or a visit no project claimed. */
  projectKey: Schema.NullOr(Schema.String),
  profileId: NonEmptyString,
  visitCount: PositiveInt,
  /** ISO timestamp. */
  lastVisitedAt: Schema.String,
  favicon: Schema.NullOr(Schema.String),
})
export type BrowserHistoryEntry = typeof BrowserHistoryEntry.Type

export const BrowserHistoryPage = Schema.Struct({
  entries: Schema.Array(BrowserHistoryEntry),
  nextCursor: Schema.NullOr(Schema.String),
})
export type BrowserHistoryPage = typeof BrowserHistoryPage.Type

// ── Downloads ─────────────────────────────────────────────────────────────

export const BrowserDownloadState = Schema.Literals(["inProgress", "completed", "cancelled", "failed"])
export type BrowserDownloadState = typeof BrowserDownloadState.Type

export const BrowserDownloadItem = Schema.Struct({
  id: NonEmptyString,
  fileName: NonEmptyString,
  url: Url,
  state: BrowserDownloadState,
  /** Known once the file is saved. */
  sizeBytes: Schema.NullOr(NonNegativeInt),
  /** ISO timestamps. */
  startedAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
})
export type BrowserDownloadItem = typeof BrowserDownloadItem.Type

// ── Find ──────────────────────────────────────────────────────────────────

/** The payload of the `findResult` output. */
export const BrowserFindResult = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(BROWSER_FIND_MAX_TEXT)),
  /** 0-based; -1 when nothing matches. */
  activeIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  total: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: BROWSER_FIND_MAX_MATCHES })),
  /** More matches exist than `total` counts. */
  capped: Schema.Boolean,
})
export type BrowserFindResult = typeof BrowserFindResult.Type

// ── General settings (Settings → Browser → General) ───────────────────────

export const BrowserOpenLinksIn = Schema.Literals(["overdeck", "system"])
export type BrowserOpenLinksIn = typeof BrowserOpenLinksIn.Type

export const BrowserZoomPercent = Schema.Literals(BROWSER_ZOOM_PERCENTS)
export type BrowserZoomPercent = typeof BrowserZoomPercent.Type

export const BrowserGeneralSettings = Schema.Struct({
  searchEngine: BrowserSearchEngine,
  /** Empty, or a template `isValidSearchUrlTemplate` accepts. */
  customSearchUrl: Schema.String.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH)),
  openLinksIn: BrowserOpenLinksIn,
  /** null: the new-tab page. */
  homePage: Schema.NullOr(Url),
  defaultZoom: BrowserZoomPercent,
  defaultAppearance: BrowserAppearance,
  defaultViewport: BrowserViewportSetting,
  /** Absolute path on the server. */
  downloadsDir: NonEmptyString,
  /** Keep session cookies across engine restarts (PAN-6045 ORCA-12). */
  keepSessionCookies: Schema.Boolean,
  /** Offer to save a login a person typed (PAN-6046 D-18, `browser.offer_to_save_passwords`). */
  offerToSavePasswords: Schema.Boolean,
  /** Ask for the system password before every fill (PAN-6046 D-9, `browser.password_fill_reauth`). */
  passwordFillReauth: Schema.Boolean,
})
export type BrowserGeneralSettings = typeof BrowserGeneralSettings.Type
