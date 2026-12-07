// PAN-6043 (browser epic PAN-6035, pillar P7): wire contract of agent browser
// observability and environment — console, network, HAR capture, request
// intercept, emulation, HTTP credentials, cookies, web storage, clipboard,
// PDF, downloads and recording (`/api/browser/agent/*`, the `browser_*` MCP
// tools and the `pan browser` verbs). PRD `.pan/drafts/PAN-6043.md` §5.1.
//
// This module imports `browser-automation.ts`, never the other way round:
// `BrowserAgentEnvironment` and `BrowserAgentMedia` live there so
// `BrowserAutomationStatus` can carry them without an import cycle.
import { Schema } from "effect"

import { BROWSER_CLIPBOARD_MAX_TEXT, BrowserDownloadState } from "./browser-chrome"
import {
  BROWSER_AUTOMATION_MAX_EVALUATION_BYTES,
  BROWSER_AUTOMATION_MAX_TIMEOUT_MS,
  BrowserAgentEnvironment,
  BrowserAgentGeolocation,
  BrowserAgentMedia,
  BrowserAutomationConsoleEntry,
  BrowserAutomationElementTarget,
  BrowserAutomationNetworkEntry,
  BrowserAutomationTabTargetFields,
} from "./browser-automation"

// ── Constants (PRD D-6, D-8, D-13, D-14, D-19) ────────────────────────────

/** Most console or network entries one call answers. */
export const BROWSER_CONSOLE_LIMIT_MAX = 200
export const BROWSER_CONSOLE_LIMIT_DEFAULT = 50
/** Most intercept rules one tab holds. */
export const BROWSER_INTERCEPT_RULES_MAX = 20
/** Largest fulfilled intercept body. */
export const BROWSER_INTERCEPT_BODY_MAX_BYTES = 1024 * 1024
/** Most intercept hits a tab keeps (newest). */
export const BROWSER_INTERCEPT_HITS_MAX = 100
/** Most extra headers one tab sends, and the longest header value. */
export const BROWSER_HEADERS_MAX = 20
export const BROWSER_HEADER_VALUE_MAX_BYTES = 8 * 1024
/** Most HAR entries one capture keeps before it answers `truncated: true`. */
export const BROWSER_HAR_ENTRIES_MAX = 10_000
/** Largest recording; the encoder stops at this size. */
export const BROWSER_RECORDING_MAX_BYTES = 50 * 1024 * 1024
/** Largest file an agent download may keep. */
export const BROWSER_AGENT_DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024
/** Longest stored web-storage value (equals the evaluate answer limit). */
export const BROWSER_STORAGE_VALUE_MAX = BROWSER_AUTOMATION_MAX_EVALUATION_BYTES

const UNTRUSTED_DESCRIPTION = "Always true: the text comes from the page and is untrusted."

const TrimmedNonEmptyString = Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty())
const Untrusted = Schema.Literal(true).annotate({ description: UNTRUSTED_DESCRIPTION })
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length

const OptionalLimit = Schema.optional(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: BROWSER_CONSOLE_LIMIT_MAX })),
).annotate({ description: `Default ${BROWSER_CONSOLE_LIMIT_DEFAULT}. At most ${BROWSER_CONSOLE_LIMIT_MAX}.` })
const OptionalSince = Schema.optional(Schema.String).annotate({
  description: "ISO timestamp: only entries after it. Pass the previous answer's `now`.",
})
const OptionalTimeoutMs = Schema.optional(
  Schema.Int.check(Schema.isGreaterThan(0)).check(
    Schema.isLessThanOrEqualTo(BROWSER_AUTOMATION_MAX_TIMEOUT_MS),
  ),
).annotate({ description: "Default 15000. At most 50000." })

/** Header map: at most 20 names, each value at most 8 KiB. The server refuses denied names (PRD D-8). */
const HeaderMap = Schema.Record(
  TrimmedNonEmptyString,
  Schema.String.check(
    Schema.makeFilter(
      (value: string) =>
        utf8Bytes(value) <= BROWSER_HEADER_VALUE_MAX_BYTES ||
        `A header value is at most ${BROWSER_HEADER_VALUE_MAX_BYTES} bytes.`,
    ),
  ),
).check(
  Schema.makeFilter(
    (headers: Record<string, string>) =>
      Object.keys(headers).length <= BROWSER_HEADERS_MAX ||
      `At most ${BROWSER_HEADERS_MAX} headers.`,
  ),
)

// ── Console and network (ORCA-21, T3-11) ──────────────────────────────────

export const BrowserConsoleInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  limit: OptionalLimit,
  level: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])).annotate({
    description: "Only these levels (log, info, warning, error, debug).",
  }),
  since: OptionalSince,
})
export type BrowserConsoleInput = typeof BrowserConsoleInput.Type

export const BrowserConsoleResult = Schema.Struct({
  entries: Schema.Array(BrowserAutomationConsoleEntry),
  total: NonNegativeInt,
  truncated: Schema.Boolean,
  now: Schema.String,
  untrusted: Untrusted,
})
export type BrowserConsoleResult = typeof BrowserConsoleResult.Type

export const BrowserNetworkInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  limit: OptionalLimit,
  since: OptionalSince,
  failedOnly: Schema.optional(Schema.Boolean),
  urlIncludes: Schema.optional(Schema.String).annotate({ description: "Only URLs containing this text." }),
  resourceType: Schema.optional(Schema.String).annotate({
    description: "Only this resource type: document, xhr, fetch, script, stylesheet, image, …",
  }),
})
export type BrowserNetworkInput = typeof BrowserNetworkInput.Type

export const BrowserNetworkResult = Schema.Struct({
  entries: Schema.Array(BrowserAutomationNetworkEntry),
  total: NonNegativeInt,
  truncated: Schema.Boolean,
  now: Schema.String,
  untrusted: Untrusted,
})
export type BrowserNetworkResult = typeof BrowserNetworkResult.Type

// ── HAR capture (ORCA-36) ─────────────────────────────────────────────────

export const BrowserStartStop = Schema.Literals(["start", "stop"])
export type BrowserStartStop = typeof BrowserStartStop.Type

export const BrowserCaptureInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  action: BrowserStartStop,
  includeBodies: Schema.optional(
    Schema.Boolean.annotate({ description: "Keep text response bodies (each ≤ 1 MiB). Default false." }),
  ),
})
export type BrowserCaptureInput = typeof BrowserCaptureInput.Type

export const BrowserCaptureResult = Schema.Struct({
  action: BrowserStartStop,
  startedAt: Schema.String,
  /** The HAR file, on stop. It holds untrusted page data. */
  path: Schema.optional(Schema.String),
  entries: Schema.optional(NonNegativeInt),
  sizeBytes: Schema.optional(NonNegativeInt),
  truncated: Schema.optional(Schema.Boolean),
})
export type BrowserCaptureResult = typeof BrowserCaptureResult.Type

// ── Intercept (ORCA-37) ───────────────────────────────────────────────────

export const BrowserInterceptAction = Schema.Literals(["continue", "abort", "fulfill"])
export type BrowserInterceptAction = typeof BrowserInterceptAction.Type

const InterceptStatus = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }))
const InterceptBody = Schema.String.check(
  Schema.makeFilter(
    (body: string) =>
      utf8Bytes(body) <= BROWSER_INTERCEPT_BODY_MAX_BYTES ||
      `An intercept body is at most ${BROWSER_INTERCEPT_BODY_MAX_BYTES} bytes.`,
  ),
)

/** What a rule does with a matching request; default `continue`. */
export const BrowserInterceptRuleSpec = Schema.Struct({
  action: Schema.optional(BrowserInterceptAction),
  headers: Schema.optional(HeaderMap),
  status: Schema.optional(InterceptStatus),
  contentType: Schema.optional(Schema.String),
  body: Schema.optional(InterceptBody),
})
export type BrowserInterceptRuleSpec = typeof BrowserInterceptRuleSpec.Type

/** One live rule, as `list` answers it: the body is replaced by its size. */
export const BrowserInterceptRule = Schema.Struct({
  id: TrimmedNonEmptyString,
  pattern: TrimmedNonEmptyString,
  action: BrowserInterceptAction,
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  status: Schema.optional(InterceptStatus),
  contentType: Schema.optional(Schema.String),
  bodyBytes: Schema.optional(NonNegativeInt),
})
export type BrowserInterceptRule = typeof BrowserInterceptRule.Type

export const BrowserInterceptInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  action: Schema.Literals(["enable", "disable", "list"]),
  patterns: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(BROWSER_INTERCEPT_RULES_MAX)),
  ).annotate({ description: "URL globs for enable (Playwright route patterns), one rule each. Default **/*." }),
  rule: Schema.optional(BrowserInterceptRuleSpec),
  ruleId: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "disable: remove only this rule. Omit to remove every rule.",
  }),
}).check(
  Schema.makeFilter((input) => {
    if (input.action === "enable") return input.ruleId === undefined || "enable does not take a ruleId."
    if (input.patterns !== undefined || input.rule !== undefined) {
      return `${input.action} does not take patterns or a rule.`
    }
    return input.action === "disable" || input.ruleId === undefined || "list does not take a ruleId."
  }),
)
export type BrowserInterceptInput = typeof BrowserInterceptInput.Type

export const BrowserInterceptHit = Schema.Struct({
  ruleId: Schema.String,
  url: Schema.String,
  method: Schema.String,
  action: BrowserInterceptAction,
  timestamp: Schema.String,
})
export type BrowserInterceptHit = typeof BrowserInterceptHit.Type

export const BrowserInterceptResult = Schema.Struct({
  rules: Schema.Array(BrowserInterceptRule),
  hits: Schema.Array(BrowserInterceptHit),
  untrusted: Untrusted,
})
export type BrowserInterceptResult = typeof BrowserInterceptResult.Type

// ── Environment and credentials (ORCA-21, ORCA-39) ────────────────────────

export const BrowserAgentCredentialsInput = Schema.Struct({
  username: Schema.String,
  password: Schema.optional(Schema.String),
  passwordFile: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Absolute path of a file request_secret delivered to you.",
  }),
  origin: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "The origin to answer. Default: the tab's current page origin.",
  }),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.password === undefined) !== (input.passwordFile === undefined) ||
      "Give exactly one of password and passwordFile.",
  ),
)
export type BrowserAgentCredentialsInput = typeof BrowserAgentCredentialsInput.Type

/** Media input: `colorScheme` is refused because browser_set_appearance owns it. */
export const BrowserAgentMediaInput = Schema.Struct({
  ...BrowserAgentMedia.fields,
  colorScheme: Schema.optional(Schema.Unknown),
}).check(
  Schema.makeFilter((media) => media.colorScheme === undefined || "Use browser_set_appearance for the color scheme."),
)
export type BrowserAgentMediaInput = typeof BrowserAgentMediaInput.Type

export const BrowserEmulateInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  offline: Schema.optional(Schema.Boolean),
  headers: Schema.optional(HeaderMap).annotate({ description: "Extra request headers. {} clears them." }),
  geolocation: Schema.optional(Schema.NullOr(BrowserAgentGeolocation)).annotate({
    description: "null clears the override.",
  }),
  media: Schema.optional(BrowserAgentMediaInput),
  credentials: Schema.optional(Schema.NullOr(BrowserAgentCredentialsInput)).annotate({
    description: "HTTP sign-in for one origin. null clears it.",
  }),
  reset: Schema.optional(Schema.Boolean.annotate({ description: "Clear every override on this tab." })),
})
export type BrowserEmulateInput = typeof BrowserEmulateInput.Type

export const BrowserGeolocationPermission = Schema.Literals(["granted", "prompt", "denied", "unknown"])
export type BrowserGeolocationPermission = typeof BrowserGeolocationPermission.Type

export const BrowserEmulateResult = Schema.Struct({
  environment: BrowserAgentEnvironment,
  geolocationPermission: Schema.optional(BrowserGeolocationPermission),
  message: Schema.optional(Schema.String),
})
export type BrowserEmulateResult = typeof BrowserEmulateResult.Type

// ── Cookies and web storage (ORCA-21) ─────────────────────────────────────

export const BrowserCookieSameSite = Schema.Literals(["Strict", "Lax", "None"])
export type BrowserCookieSameSite = typeof BrowserCookieSameSite.Type

/** One cookie as Playwright reports it; `expires` is epoch seconds, -1 for a session cookie. */
export const BrowserCookie = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  domain: Schema.String,
  path: Schema.String,
  expires: Schema.Number,
  httpOnly: Schema.Boolean,
  secure: Schema.Boolean,
  sameSite: BrowserCookieSameSite,
})
export type BrowserCookie = typeof BrowserCookie.Type

export const BrowserCookiesInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  action: Schema.Literals(["get", "set", "delete"]),
  url: Schema.optional(TrimmedNonEmptyString),
  name: Schema.optional(TrimmedNonEmptyString),
  value: Schema.optional(Schema.String),
  domain: Schema.optional(TrimmedNonEmptyString),
  path: Schema.optional(TrimmedNonEmptyString),
  secure: Schema.optional(Schema.Boolean),
  httpOnly: Schema.optional(Schema.Boolean),
  sameSite: Schema.optional(BrowserCookieSameSite),
  expires: Schema.optional(Schema.Number).annotate({ description: "Epoch seconds. Omit for a session cookie." }),
}).check(
  Schema.makeFilter((input) => {
    if (input.action === "set") {
      if (input.name === undefined || input.value === undefined) return "set needs a name and a value."
      if (input.url !== undefined && input.domain !== undefined) return "Give url or domain, not both."
      return true
    }
    if (input.action === "delete") return input.name !== undefined || "delete needs a name."
    return true
  }),
)
export type BrowserCookiesInput = typeof BrowserCookiesInput.Type

export const BrowserCookiesResult = Schema.Struct({
  cookies: Schema.optional(Schema.Array(BrowserCookie)),
  deleted: Schema.optional(NonNegativeInt),
  untrusted: Untrusted,
})
export type BrowserCookiesResult = typeof BrowserCookiesResult.Type

export const BrowserStorageInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  area: Schema.Literals(["local", "session"]),
  action: Schema.Literals(["get", "set", "clear"]),
  key: Schema.optional(Schema.String),
  value: Schema.optional(Schema.String.check(Schema.isMaxLength(BROWSER_STORAGE_VALUE_MAX))),
}).check(
  Schema.makeFilter((input) => {
    if (input.action === "set") {
      return (input.key !== undefined && input.value !== undefined) || "set needs a key and a value."
    }
    if (input.value !== undefined) return `${input.action} does not take a value.`
    return input.action === "get" || input.key === undefined || "clear does not take a key."
  }),
)
export type BrowserStorageInput = typeof BrowserStorageInput.Type

export const BrowserStorageResult = Schema.Struct({
  value: Schema.optional(Schema.NullOr(Schema.String)),
  entries: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  untrusted: Untrusted,
})
export type BrowserStorageResult = typeof BrowserStorageResult.Type

// ── Clipboard (ORCA-54) ───────────────────────────────────────────────────

export const BrowserClipboardInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  action: Schema.Literals(["read", "write"]),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(BROWSER_CLIPBOARD_MAX_TEXT))),
}).check(
  Schema.makeFilter((input) =>
    input.action === "write"
      ? input.text !== undefined || "write needs text."
      : input.text === undefined || "read does not take text.",
  ),
)
export type BrowserClipboardInput = typeof BrowserClipboardInput.Type

export const BrowserClipboardResult = Schema.Struct({
  text: Schema.optional(Schema.String),
  /** `browser`: the browser's own clipboard; `tab`: the last text this tab copied or an agent wrote. */
  source: Schema.optional(Schema.Literals(["browser", "tab"])),
  note: Schema.optional(Schema.String),
  untrusted: Schema.optional(Untrusted),
})
export type BrowserClipboardResult = typeof BrowserClipboardResult.Type

// ── PDF (ORCA-21, ORCA-22) ────────────────────────────────────────────────

export const BrowserPdfInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  landscape: Schema.optional(Schema.Boolean),
  format: Schema.optional(Schema.Literals(["Letter", "A4", "Legal"])),
  printBackground: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
})
export type BrowserPdfInput = typeof BrowserPdfInput.Type

export const BrowserPdfResult = Schema.Struct({
  path: Schema.String,
  sizeBytes: NonNegativeInt,
})
export type BrowserPdfResult = typeof BrowserPdfResult.Type

// ── Downloads (T3-11) ─────────────────────────────────────────────────────

export const BrowserDownloadInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  target: Schema.optional(BrowserAutomationElementTarget).annotate({
    description: "Click this element and wait for the download it starts.",
  }),
  downloadId: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Wait for this download (from an earlier inProgress answer).",
  }),
  path: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Absolute path inside your workspace or ~/.overdeck/tmp to copy the finished file to.",
  }),
  timeoutMs: OptionalTimeoutMs,
  expectUrl: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Refuse the click when the tab's URL is not exactly this.",
  }),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.target === undefined) !== (input.downloadId === undefined) ||
      "Give exactly one of target and downloadId.",
  ),
)
export type BrowserDownloadInput = typeof BrowserDownloadInput.Type

export const BrowserDownloadResult = Schema.Struct({
  downloadId: Schema.String,
  fileName: Schema.optional(Schema.String),
  state: BrowserDownloadState,
  sizeBytes: Schema.optional(Schema.NullOr(NonNegativeInt)),
  url: Schema.optional(Schema.String),
  /** The saved file of your own agent download, else null. */
  path: Schema.NullOr(Schema.String),
  error: Schema.optional(Schema.NullOr(Schema.String)),
})
export type BrowserDownloadResult = typeof BrowserDownloadResult.Type

// ── Recording (T3-26, T3-30) ──────────────────────────────────────────────

export const BrowserRecordInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  action: BrowserStartStop,
})
export type BrowserRecordInput = typeof BrowserRecordInput.Type

export const BrowserRecordResult = Schema.Struct({
  action: BrowserStartStop,
  startedAt: Schema.String,
  path: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.Literals(["video/webm", "video/mp4"])),
  sizeBytes: Schema.optional(NonNegativeInt),
  truncated: Schema.optional(Schema.Boolean),
})
export type BrowserRecordResult = typeof BrowserRecordResult.Type

