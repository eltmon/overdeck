// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/shared/browser/passwords/browser-passwords-types.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
// upstream: src/shared/browser/prompts/browser-passkey-request.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 adaptations (PRD §5.2, D-8, D-9, D-12, D-15): Orca's TypeScript types become Effect
// schemas, because these shapes cross `/ws/browser` and the REST routes. Orca's renderer ↔ main IPC
// events become `/ws/browser` stream inputs and viewer outputs; `browserPageId` is dropped (one
// stream serves one tab). The save prompt gains the profile name and an expiry (the key icon keeps
// the offer for 5 minutes, D-10). Availability carries a typed reason and its message; the re-auth
// method is the server's system password (`system-password`) or `unavailable`, never Touch ID
// (D-9). Status adds the server's platform and machine name. The passkey notice becomes
// `BrowserPasskeyRequest` with a string request id, the time it started, the platform that runs
// Chromium and whether it is held while an agent leads the tab (D-13). The IPC channel constants
// are not ported. `browserPasswordsUnavailableCopy` and `browserPasskeyPlatformLine` are new.
//
// Trust layout (Orca): the page script only describes forms and applies a fill it was handed; the
// server owns every secret, origin and save decision; the dashboard sees ids, origins and
// usernames, and a password only after an explicit, re-authenticated reveal in Settings.
import { Schema } from "effect"

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
/** Ids the page script or the server mint (field tokens, request ids, prompt ids). */
const Token = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

/** The longest username the save prompt accepts (an edited username, D-17d). */
export const BROWSER_PASSWORD_MAX_USERNAME = 1000

// ── Saved logins ──────────────────────────────────────────────────────────

/** A saved login as the dashboard may see it: never the password or the note. */
export const BrowserPasswordEntrySummary = Schema.Struct({
  id: NonEmptyString,
  /** `scheme://host[:port]` of the page the login was saved from. */
  origin: NonEmptyString,
  username: Schema.String,
  createdAt: Schema.Int,
  updatedAt: Schema.Int,
  lastUsedAt: Schema.NullOr(Schema.Int),
})
export type BrowserPasswordEntrySummary = typeof BrowserPasswordEntrySummary.Type

/** One fill-dropdown row. */
export const BrowserPasswordSuggestion = Schema.Struct({
  entryId: NonEmptyString,
  username: Schema.String,
  origin: NonEmptyString,
  /** False when matched by registrable domain only; the dropdown labels these with their origin. */
  exactOrigin: Schema.Boolean,
})
export type BrowserPasswordSuggestion = typeof BrowserPasswordSuggestion.Type

export const BrowserPasswordFieldRole = Schema.Literals(["username", "password", "new-password"])
export type BrowserPasswordFieldRole = typeof BrowserPasswordFieldRole.Type

/** A field box in page CSS pixels, relative to the viewport. */
export const BrowserPasswordRect = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
})
export type BrowserPasswordRect = typeof BrowserPasswordRect.Type

export const BrowserPasswordSavePromptMode = Schema.Literals(["save", "update"])
export type BrowserPasswordSavePromptMode = typeof BrowserPasswordSavePromptMode.Type

/** A pending save offer. The captured password stays in server memory (PRD D-10, H-4). */
export const BrowserPasswordSavePrompt = Schema.Struct({
  promptId: Token,
  origin: NonEmptyString,
  username: Schema.String,
  mode: BrowserPasswordSavePromptMode,
  /** The Overdeck profile the login would be saved in. */
  profileName: Schema.String,
  /** ISO time after which the key icon can no longer reopen the offer. */
  expiresAt: Schema.String,
})
export type BrowserPasswordSavePrompt = typeof BrowserPasswordSavePrompt.Type

export const BrowserPasswordSavePromptAction = Schema.Literals(["save", "never", "dismiss"])
export type BrowserPasswordSavePromptAction = typeof BrowserPasswordSavePromptAction.Type

/** Why a fill did not happen. The first four come from the page script (Orca). */
export const BrowserPasswordFillFailureReason = Schema.Literals([
  "field-gone",
  "not-visible",
  "not-editable",
  "username-mismatch",
  "unavailable",
  "reauth-required",
  "origin-changed",
])
export type BrowserPasswordFillFailureReason = typeof BrowserPasswordFillFailureReason.Type

// ── Availability, re-auth and status ──────────────────────────────────────

export const BROWSER_PASSWORD_UNAVAILABLE_REASONS = [
  "noKeyStore",
  "keyStoreLocked",
  "keyLost",
  "unreadable",
  "unsupportedPlatform",
] as const
export const BrowserPasswordUnavailableReason = Schema.Literals(BROWSER_PASSWORD_UNAVAILABLE_REASONS)
export type BrowserPasswordUnavailableReason = typeof BrowserPasswordUnavailableReason.Type

export const BrowserPasswordsAvailability = Schema.Union([
  Schema.Struct({ available: Schema.Literal(true) }),
  Schema.Struct({
    available: Schema.Literal(false),
    reason: BrowserPasswordUnavailableReason,
    message: Schema.String,
  }),
])
export type BrowserPasswordsAvailability = typeof BrowserPasswordsAvailability.Type

/** How the server confirms the user before a password is shown, copied or (optionally) filled. */
export const BrowserPasswordReauthMethod = Schema.Literals(["system-password", "unavailable"])
export type BrowserPasswordReauthMethod = typeof BrowserPasswordReauthMethod.Type

/** The OS that runs the server and its Chromium. */
export const BrowserPasswordsPlatform = Schema.Literals(["darwin", "linux", "win32", "other"])
export type BrowserPasswordsPlatform = typeof BrowserPasswordsPlatform.Type

export const BrowserPasswordsStatus = Schema.Struct({
  availability: BrowserPasswordsAvailability,
  reauthMethod: BrowserPasswordReauthMethod,
  platform: BrowserPasswordsPlatform,
  /** The server machine's name, for copy such as "None is running … on {machine}". */
  machine: Schema.String,
})
export type BrowserPasswordsStatus = typeof BrowserPasswordsStatus.Type

/** Counts an import reports (Orca). */
export const BrowserPasswordImportSummary = Schema.Struct({
  imported: Schema.Int,
  /** Already saved with the same password. */
  duplicates: Schema.Int,
  /** Same origin and username already saved with a different password; kept as saved. */
  conflicts: Schema.Int,
  /** Rows without a usable http(s) URL or password. */
  invalid: Schema.Int,
  /** Chromium rows that cannot be decrypted (app-bound encryption); export a CSV instead. */
  undecryptable: Schema.Int,
})
export type BrowserPasswordImportSummary = typeof BrowserPasswordImportSummary.Type

// ── Passkeys ──────────────────────────────────────────────────────────────

/** A passkey request a page is waiting on (PRD D-15). */
export const BrowserPasskeyRequest = Schema.Struct({
  requestId: Token,
  origin: Schema.String,
  requestedAt: Schema.String,
  platform: BrowserPasswordsPlatform,
  /** True while an agent leads the tab and the request was not passed to Chromium (D-13). */
  held: Schema.Boolean,
  /** PAN-6050 D-15: the tab renders in the desktop app; `touchId` when Touch ID passkeys work there. */
  desktop: Schema.optional(Schema.Struct({ touchId: Schema.Boolean })),
})
export type BrowserPasskeyRequest = typeof BrowserPasskeyRequest.Type

// ── Stream inputs (controller, person viewer only) ────────────────────────

export const BrowserPasswordSaveAnswerInput = Schema.Struct({
  type: Schema.Literal("passwordSaveAnswer"),
  promptId: Token,
  action: BrowserPasswordSavePromptAction,
  /** Edited username from the prompt; ignored unless action is `save`. */
  username: Schema.optional(Schema.String.check(Schema.isMaxLength(BROWSER_PASSWORD_MAX_USERNAME))),
})

export const BrowserPasswordFillInput = Schema.Struct({
  type: Schema.Literal("passwordFill"),
  requestId: Token,
  fieldToken: Token,
  entryId: Token,
  /** The one-time ticket a `purpose: 'fill'` re-auth returned, when fills need the password. */
  fillTicket: Schema.optional(Token),
})

/** Escape in the fill dropdown. */
export const BrowserPasswordFieldDismissInput = Schema.Struct({
  type: Schema.Literal("passwordFieldDismiss"),
  fieldToken: Token,
})

export const BrowserPasskeyCancelInput = Schema.Struct({
  type: Schema.Literal("passkeyCancel"),
  requestId: Token,
})

/** The password and passkey members of `BrowserStreamInput`. */
export const BROWSER_PASSWORD_STREAM_INPUTS = [
  BrowserPasswordSaveAnswerInput,
  BrowserPasswordFillInput,
  BrowserPasswordFieldDismissInput,
  BrowserPasskeyCancelInput,
] as const

// ── Viewer outputs ────────────────────────────────────────────────────────

/** Sent to person viewers on change and on attach; `null` when the offer closed. */
export const BrowserPasswordSavePromptOutput = Schema.Struct({
  type: Schema.Literal("passwordSavePrompt"),
  prompt: Schema.NullOr(BrowserPasswordSavePrompt),
})
export type BrowserPasswordSavePromptOutput = typeof BrowserPasswordSavePromptOutput.Type

export const BrowserPasswordFieldState = Schema.Struct({
  fieldToken: Token,
  role: BrowserPasswordFieldRole,
  rect: BrowserPasswordRect,
  suggestions: Schema.Array(BrowserPasswordSuggestion),
})
export type BrowserPasswordFieldState = typeof BrowserPasswordFieldState.Type

/** Sent to the controlling person viewer; `null` when the field lost focus. */
export const BrowserPasswordFieldOutput = Schema.Struct({
  type: Schema.Literal("passwordField"),
  field: Schema.NullOr(BrowserPasswordFieldState),
})
export type BrowserPasswordFieldOutput = typeof BrowserPasswordFieldOutput.Type

export const BrowserPasswordFillResultOutput = Schema.Struct({
  type: Schema.Literal("passwordFillResult"),
  requestId: Token,
  ok: Schema.Boolean,
  reason: Schema.optional(BrowserPasswordFillFailureReason),
})
export type BrowserPasswordFillResultOutput = typeof BrowserPasswordFillResultOutput.Type

/** Sent to every viewer on change and on attach; `null` when the page stopped waiting. */
export const BrowserPasskeyRequestOutput = Schema.Struct({
  type: Schema.Literal("passkeyRequest"),
  request: Schema.NullOr(BrowserPasskeyRequest),
})
export type BrowserPasskeyRequestOutput = typeof BrowserPasskeyRequestOutput.Type

/** The password and passkey members of `BrowserViewerOutput`. */
export const BROWSER_PASSWORD_VIEWER_OUTPUTS = [
  BrowserPasswordSavePromptOutput,
  BrowserPasswordFieldOutput,
  BrowserPasswordFillResultOutput,
  BrowserPasskeyRequestOutput,
] as const

// ── Page script protocol (Orca guest ↔ main types) ────────────────────────
//
// What the detector in the `overdeck-passwords` world reports to the host, and what the host asks
// it to do (PRD D-6). Plain types: the host re-checks every report in
// `src/lib/browser/passwords/payloads.ts`, because page code may have compromised the page process.

/** The report kinds the detector sends through its binding (Orca's guest channel names). */
export const BROWSER_PASSWORD_PAGE_REPORT_KINDS = [
  "pageForms",
  "typed",
  "submitted",
  "formGone",
  "fieldFocused",
  "fieldBlurred",
  "fillResult",
] as const
export type BrowserPasswordPageReportKind = (typeof BROWSER_PASSWORD_PAGE_REPORT_KINDS)[number]

export type BrowserPasswordFormKind = "login" | "signup" | "change" | "username-only"

/** One credential form as the page script sees it. Never carries values. */
export type BrowserPasswordFormSummary = {
  /** Stable for the life of the document: same form element → same signature. */
  formSignature: string
  kind: BrowserPasswordFormKind
  /** name || id of the classified fields, used to recognise the same form after a failed login. */
  usernameFieldName: string | null
  passwordFieldName: string | null
  /** Resolved absolute action URL, or null for formless/script-submitted forms. */
  action: string | null
}

export type BrowserPasswordGuestPageForms = { forms: BrowserPasswordFormSummary[] }

export type BrowserPasswordGuestEnable = {
  /** Only a document a login navigated to reports page forms; elsewhere the host ignores them. */
  reportPageForms: boolean
}

/** Values the user typed (trusted input only), keyed to the form they came from. */
export type BrowserPasswordGuestCapture = BrowserPasswordFormSummary & {
  username: string | null
  /** Current password for login forms; null for username-only steps. */
  password: string | null
  /** New password for sign-up and change forms. */
  newPassword: string | null
}

export type BrowserPasswordSubmitSource = "submit" | "enter" | "button"

export type BrowserPasswordGuestSubmitted = BrowserPasswordGuestCapture & {
  source: BrowserPasswordSubmitSource
}

export type BrowserPasswordGuestFormGone = { formSignature: string }

export type BrowserPasswordGuestFieldFocused = {
  /** Opaque, per-document handle the page script resolves back to the element on fill. */
  fieldToken: string
  formSignature: string
  role: BrowserPasswordFieldRole
  /** Field box in page CSS pixels, relative to the top-level viewport. */
  rect: BrowserPasswordRect
  /** The page's `innerWidth`. */
  viewportWidth: number
}

export type BrowserPasswordGuestFieldBlurred = { fieldToken: string; reason?: "focusout" }

/** What the host hands the page script to fill. */
export type BrowserPasswordFillRequest = {
  requestId: string
  fieldToken: string
  /** Null when the form has no username field, or it already holds a non-placeholder value. */
  username: string | null
  password: string
}

/** The page script's answer to a fill. */
export type BrowserPasswordFillResult = {
  requestId: string
  ok: boolean
  /** Why the page script refused: field gone, hidden, disabled or read-only, or another account's username is fixed in place. */
  reason?: "field-gone" | "not-visible" | "not-editable" | "username-mismatch"
}

// ── Copy (PRD §5.11, D-12) ────────────────────────────────────────────────

/** Why passwords cannot be used on `machine` now. */
export function browserPasswordsUnavailableCopy(
  reason: BrowserPasswordUnavailableReason,
  vars: { readonly machine: string },
): string {
  const machine = vars.machine
  switch (reason) {
    case "noKeyStore":
      return `Saved passwords need a system keyring (Secret Service, such as GNOME Keyring or KWallet). None is running for the Overdeck server on ${machine}, so Overdeck does not save or fill passwords there.`
    case "keyStoreLocked":
      return `Unlock your system keyring on ${machine} to use saved passwords.`
    case "keyLost":
      return `Saved passwords exist on ${machine} but could not be decrypted. Overdeck keeps the file and does not overwrite it.`
    case "unreadable":
      return `Saved passwords exist on ${machine} but could not be read.`
    case "unsupportedPlatform":
      return `Saved passwords are not supported on the operating system of ${machine}.`
  }
}

/** Why Reveal and Copy are refused when the server has no password verifier (D-9). */
export function browserPasswordReauthUnavailableCopy(vars: { readonly machine: string }): string {
  return `Overdeck cannot check your system password on ${vars.machine}, so it cannot show or copy saved passwords. Filling still works.`
}

/**
 * The passkey banner's line for the OS that runs Chromium (D-12). A native desktop tab
 * (PAN-6050 D-15) runs in the desktop app: on macOS Touch ID works there only in a signed build.
 */
export function browserPasskeyPlatformLine(
  platform: BrowserPasswordsPlatform,
  desktop?: { readonly touchId: boolean },
): string {
  if (desktop !== undefined && platform === "darwin") {
    return desktop.touchId
      ? "Touch ID is available in this desktop tab."
      : "Touch ID passkeys need a signed desktop build; open the page in your system browser."
  }
  switch (platform) {
    case "linux":
      return "Passkeys on this machine work with USB security keys only."
    case "darwin":
      return "Touch ID passkeys open in your system browser."
    case "win32":
      return "Use Windows Hello or a security key."
    case "other":
      return "Passkeys may not work in this browser."
  }
}

// ── Passkey helpers (Orca, unchanged) ─────────────────────────────────────

/** Formats an http(s) origin as its host for UI copy; null for opaque or non-web origins. */
export function formatBrowserPasskeyOriginLabel(origin: string): string | null {
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null
    }
    return parsed.host || null
  } catch {
    return null
  }
}

/** Keeps the top-level URL when same-origin, else opens the requesting popup/iframe http(s) origin. */
export function resolveBrowserPasskeyExternalUrl(pageUrl: string, requestOrigin: string): string {
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(requestOrigin)
  } catch {
    return pageUrl
  }
  if (
    (parsedOrigin.protocol !== "https:" && parsedOrigin.protocol !== "http:") ||
    !parsedOrigin.host
  ) {
    return pageUrl
  }
  try {
    const parsedPage = new URL(pageUrl)
    if (
      (parsedPage.protocol === "https:" || parsedPage.protocol === "http:") &&
      parsedPage.origin === parsedOrigin.origin
    ) {
      return pageUrl
    }
  } catch {
    // Blank or non-URL top-level page; fall back to the requesting origin.
  }
  return parsedOrigin.origin
}

/** What an agent should do about a page's pending passkey request. */
export function formatBrowserPasskeyRequest(origin: string, dismissCommand: string): string {
  return `${origin} is waiting for a passkey or security key, which you can't provide. Ask the user to finish it, or run \`${dismissCommand}\` to cancel it.`
}
