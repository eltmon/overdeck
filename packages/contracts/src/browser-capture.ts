// PAN-6052 (browser epic PAN-6035, pillar P16): contracts of user captures (screenshots and
// recordings of a tab, kept in `~/.overdeck/browser/captures/`) and of local documents opened in a
// tab (`.html`, `.htm`, `.pdf`, `.svg` served from a `<grant>.doc.overdeck.invalid` origin).
// The capture list is read from the captures folder; nothing here is stored state (epic D7).
import { Schema } from "effect"

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

// ── Captures ──────────────────────────────────────────────────────────────

/**
 * File name of a user capture: `browser-<kind>-<site>-<UTC yyyymmddThhmmssZ>-<8 hex>.<ext>`.
 * Every capture route refuses a name that does not match, so a name can never leave the folder.
 */
export const BROWSER_CAPTURE_NAME_PATTERN =
  /^browser-(screenshot|recording)-[a-z0-9-]{1,48}-\d{8}T\d{6}Z-[0-9a-f]{8}\.(png|webm|mp4)$/

/** A user recording stops and saves what it has at this size (`truncated: true`). */
export const BROWSER_USER_RECORDING_MAX_BYTES = 500 * 1024 * 1024
/** A user recording stops and saves at this length. */
export const BROWSER_USER_RECORDING_MAX_MS = 30 * 60 * 1000
/** Encoder frame rates `browser.recording_frame_rate` accepts. */
export const BROWSER_RECORDING_FRAME_RATES = [30, 60] as const
export type BrowserRecordingFrameRate = (typeof BROWSER_RECORDING_FRAME_RATES)[number]
/** Range and default of `browser.capture_retention_days`. */
export const BROWSER_CAPTURE_RETENTION_DAYS = { min: 1, max: 365, default: 30 } as const

export const BrowserCaptureKind = Schema.Literals(["screenshot", "recording"])
export type BrowserCaptureKind = typeof BrowserCaptureKind.Type

/** One file of the captures folder. */
export const BrowserCapture = Schema.Struct({
  name: NonEmptyString,
  kind: BrowserCaptureKind,
  /** Absolute path on the dashboard host. */
  path: NonEmptyString,
  mimeType: NonEmptyString,
  sizeBytes: NonNegativeInt,
  /** ISO 8601. */
  createdAt: Schema.String,
  /** The page the capture was taken of, when known (a listed file does not record it). */
  pageUrl: Schema.NullOr(Schema.String),
  /** The recording stopped at the size limit or the stop deadline. */
  truncated: Schema.optional(Schema.Boolean),
})
export type BrowserCapture = typeof BrowserCapture.Type

/** `GET /api/browser/captures`: newest first, at most 200. */
export const BrowserCaptureList = Schema.Struct({
  captures: Schema.Array(BrowserCapture),
  /** Every capture in the folder, not only the listed ones. */
  count: NonNegativeInt,
  totalBytes: NonNegativeInt,
  directory: NonEmptyString,
})
export type BrowserCaptureList = typeof BrowserCaptureList.Type

/** Body of `POST /api/browser/tabs/:tabId/recording` that starts a recording. */
export const BrowserRecordingStart = Schema.Struct({
  action: Schema.Literal("start"),
  /** Glyph style of key labels: `⌘⇧K` (mac) or `Ctrl + Shift + K` (pc). */
  keyStyle: Schema.Literals(["mac", "pc"]),
})
export type BrowserRecordingStart = typeof BrowserRecordingStart.Type

/** Body of `POST /api/browser/tabs/:tabId/recording` that stops the tab's recording. */
export const BrowserRecordingStop = Schema.Struct({
  action: Schema.Literal("stop"),
})
export type BrowserRecordingStop = typeof BrowserRecordingStop.Type

export const BrowserRecordingRequest = Schema.Union([BrowserRecordingStart, BrowserRecordingStop])
export type BrowserRecordingRequest = typeof BrowserRecordingRequest.Type

export const BrowserRecordingEndReason = Schema.Literals([
  "stopped",
  "size_limit",
  "duration_limit",
  "tab_closed",
  "page_replaced",
  "failed",
])
export type BrowserRecordingEndReason = typeof BrowserRecordingEndReason.Type

// ── Documents ─────────────────────────────────────────────────────────────

/** A file named through an explorer root (`issue:PAN-1`, a project root, …) and a path inside it. */
export const BrowserDocumentRef = Schema.Struct({
  root: NonEmptyString,
  path: NonEmptyString,
})
export type BrowserDocumentRef = typeof BrowserDocumentRef.Type

/** File types a tab opens as a document. */
export const BROWSER_DOCUMENT_EXTENSIONS = [".html", ".htm", ".pdf", ".svg"] as const
/** Document origins are `https://<32 hex grant id>.doc.overdeck.invalid`. */
export const BROWSER_DOCUMENT_HOST_SUFFIX = ".doc.overdeck.invalid"

// ── Failure copy ──────────────────────────────────────────────────────────

/** Error codes of the capture and document routes; each has a message that names the next step. */
export const BROWSER_CAPTURE_FAILURE_CODES = [
  "tab_not_found",
  "tab_not_live",
  "capture_timeout",
  "capture_failed",
  "recording_failed",
  "capture_not_found",
  "recording_active",
  "recording_busy",
  "recording_not_active",
  "invalid_document",
  "document_outside_projects",
  "document_not_found",
  "document_expired",
  "not_a_document",
  "artifact_invalid",
] as const
export type BrowserCaptureFailureCode = (typeof BROWSER_CAPTURE_FAILURE_CODES)[number]

/**
 * Route messages (PRD §6.4). `{reason}` and `{title}` are filled by
 * {@link browserCaptureFailureMessage}.
 */
export const browserCaptureFailureCopy: Record<BrowserCaptureFailureCode, string> = {
  tab_not_found: "This tab no longer exists. Open the page in a new tab.",
  tab_not_live: "This tab is not loaded. Reload it, then take the screenshot.",
  capture_timeout: "The page did not produce a frame within 5 s. Try again.",
  capture_failed: "The screenshot failed: {reason}.",
  recording_failed: "The recording failed: {reason}.",
  capture_not_found: "That capture does not exist. It may have been deleted or pruned.",
  recording_active: "This tab is already being recorded.",
  recording_busy: "Another tab is being recorded: {title}. Stop that recording first.",
  recording_not_active: "This tab is not being recorded.",
  invalid_document: "Overdeck opens .html, .htm, .pdf and .svg files.",
  document_outside_projects: "Overdeck opens files inside your registered projects only.",
  document_not_found:
    "That file does not exist on this machine. Files on a linked machine open there (coming with P11).",
  document_expired:
    "This document link has expired. Open the file again from the explorer or the address bar.",
  not_a_document: "Share as artifact works on local HTML files opened in the browser.",
  artifact_invalid: "This file can't be shared as an artifact. Fix the problems listed, then try again.",
}

/** The message of `code` with `{reason}` and `{title}` filled in. */
export function browserCaptureFailureMessage(
  code: BrowserCaptureFailureCode,
  vars: { readonly reason?: string; readonly title?: string } = {},
): string {
  // Function replacers: a page title may contain `$&` or `$'`, which a replacement string would expand.
  return browserCaptureFailureCopy[code]
    .replace("{reason}", () => vars.reason ?? "unknown error")
    .replace("{title}", () => vars.title ?? "untitled tab")
}
