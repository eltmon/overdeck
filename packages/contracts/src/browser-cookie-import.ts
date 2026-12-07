// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/contracts/src/browserImport.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations (PRD §5.2, §5.13): source ids add `comet` (from Orca); sources carry their
// engine and a `blocked` reason instead of t3code's `unavailable`; the failure reasons are the
// wizard's wait, blocked and inline reasons (JSON file, policy, check and target reasons are new);
// the import is split into a check (counts and domain names only, never a cookie value) and a run
// with a pollable status, so the input, check, target, result and run-status schemas are Overdeck's;
// the source list carries the machine, platform, policy, last import and imported profile ids.
// t3code's `BROWSER_IMPORT_FAILURE_COPY` record becomes `browserCookieImportFailureCopy`, which
// returns a title for the wait and blocked steps and substitutes the browser, profile and machine.
// `NonEmptyString` is a local copy, as in `browser-profile.ts`; t3code's
// `DesktopPreviewImportCookiesInputSchema` is not ported (no Electron IPC here).
import { Schema } from "effect"
import { BROWSER_PROFILE_MAX_COUNT } from "./browser-profile"

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

export const BROWSER_COOKIE_IMPORT_SOURCE_IDS = [
  "chrome",
  "chromium",
  "edge",
  "brave",
  "vivaldi",
  "opera",
  "arc",
  "helium",
  "comet",
  "firefox",
  "zen",
  "safari",
] as const

export const BrowserCookieImportSourceId = Schema.Literals(BROWSER_COOKIE_IMPORT_SOURCE_IDS)
export type BrowserCookieImportSourceId = typeof BrowserCookieImportSourceId.Type

export const BrowserCookieImportEngine = Schema.Literals(["chromium", "firefox", "safari"])
export type BrowserCookieImportEngine = typeof BrowserCookieImportEngine.Type

/** A source row that cannot be selected. */
export const BrowserCookieImportBlockReason = Schema.Literals(["appBoundEncryption", "unsupportedPlatform"])
export type BrowserCookieImportBlockReason = typeof BrowserCookieImportBlockReason.Type

export const BrowserCookieImportFailureReason = Schema.Literals([
  // wait steps
  "browserRunning",
  "needsKeychainApproval",
  "keychainItemMissing",
  "keychainUnavailable",
  "needsFullDiskAccess",
  // blocked step
  "appBoundEncryption",
  "unsupportedPlatform",
  // inline errors
  "notInstalled",
  "unknownSource",
  "unknownSourceProfile",
  "readFailed",
  "noCookies",
  "fileTooLarge",
  "fileInvalidJson",
  "fileNotArray",
  "fileEmpty",
  "fileNoValidCookies",
  "policyDenied",
  "checkExpired",
  "invalidTarget",
  "profileLimitReached",
  "invalidProfileName",
  "sessionUnavailable",
  "importBusy",
])
export type BrowserCookieImportFailureReason = typeof BrowserCookieImportFailureReason.Type

export const BrowserCookieImportSourceProfile = Schema.Struct({
  directory: NonEmptyString,
  name: NonEmptyString,
  cookieCount: Schema.NullOr(Schema.Int),
})
export type BrowserCookieImportSourceProfile = typeof BrowserCookieImportSourceProfile.Type

export const BrowserCookieImportSource = Schema.Struct({
  id: BrowserCookieImportSourceId,
  name: NonEmptyString,
  engine: BrowserCookieImportEngine,
  profiles: Schema.Array(BrowserCookieImportSourceProfile),
  blocked: Schema.NullOr(BrowserCookieImportBlockReason),
})
export type BrowserCookieImportSource = typeof BrowserCookieImportSource.Type

export const BrowserCookieImportPolicy = Schema.Struct({
  allowed: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
  organization: Schema.NullOr(Schema.String),
  supportUrl: Schema.NullOr(Schema.String),
})
export type BrowserCookieImportPolicy = typeof BrowserCookieImportPolicy.Type

export const BrowserCookieImportRecord = Schema.Struct({
  profileId: NonEmptyString,
  profileName: Schema.String,
  sourceLabel: Schema.String,
  imported: Schema.Int,
  skipped: Schema.Int,
  /** ISO 8601. */
  importedAt: Schema.String,
})
export type BrowserCookieImportRecord = typeof BrowserCookieImportRecord.Type

export const BrowserCookieImportSourceList = Schema.Struct({
  machine: Schema.String,
  platform: Schema.String,
  sources: Schema.Array(BrowserCookieImportSource),
  policy: BrowserCookieImportPolicy,
  lastImport: Schema.NullOr(BrowserCookieImportRecord),
  /** Distinct profile ids that have at least one import in history (the new-tab hint hides for them). */
  importedProfileIds: Schema.Array(NonEmptyString),
})
export type BrowserCookieImportSourceList = typeof BrowserCookieImportSourceList.Type

export const BrowserCookieImportCheckInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("browser"),
    sourceId: BrowserCookieImportSourceId,
    profileDirectory: NonEmptyString,
  }),
  Schema.Struct({ kind: Schema.Literal("file"), fileName: NonEmptyString, text: Schema.String }),
])
export type BrowserCookieImportCheckInput = typeof BrowserCookieImportCheckInput.Type

export const BrowserCookieImportCheck = Schema.Struct({
  checkId: NonEmptyString,
  /** "Chrome · Default" or the file name. */
  sourceLabel: Schema.String,
  /** "Chrome" or "JSON file": the new profile's recorded source. */
  sourceName: Schema.String,
  total: Schema.Int,
  importable: Schema.Int,
  skippedGoogle: Schema.Int,
  skippedInvalid: Schema.Int,
  /** At most `BROWSER_COOKIE_IMPORT_PREVIEW_DOMAINS`, most cookies first. */
  domains: Schema.Array(Schema.String),
  moreDomains: Schema.Int,
})
export type BrowserCookieImportCheck = typeof BrowserCookieImportCheck.Type

export const BrowserCookieImportTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("existing"), profileId: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("new"), name: NonEmptyString }),
])
export type BrowserCookieImportTarget = typeof BrowserCookieImportTarget.Type

export const BrowserCookieImportResult = Schema.Struct({
  profileId: NonEmptyString,
  profileName: Schema.String,
  imported: Schema.Int,
  skipped: Schema.Int,
  skippedGoogle: Schema.Int,
  skippedInvalid: Schema.Int,
  /** At most `BROWSER_COOKIE_IMPORT_SKIPPED_DOMAINS`, Google domains first. */
  skippedDomains: Schema.Array(Schema.String),
})
export type BrowserCookieImportResult = typeof BrowserCookieImportResult.Type

export const BrowserCookieImportRunStatus = Schema.Struct({
  checkId: NonEmptyString,
  state: Schema.Literals(["running", "done", "failed"]),
  total: Schema.Int,
  written: Schema.Int,
  currentDomain: Schema.NullOr(Schema.String),
  result: Schema.NullOr(BrowserCookieImportResult),
  failure: Schema.NullOr(
    Schema.Struct({ reason: BrowserCookieImportFailureReason, message: Schema.String }),
  ),
})
export type BrowserCookieImportRunStatus = typeof BrowserCookieImportRunStatus.Type

export const BROWSER_COOKIE_IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024
export const BROWSER_COOKIE_IMPORT_MAX_FILE_ENTRIES = 20_000
export const BROWSER_COOKIE_IMPORT_PREVIEW_DOMAINS = 12
export const BROWSER_COOKIE_IMPORT_SKIPPED_DOMAINS = 20

/** The source-row sub-line for a source blocked with `appBoundEncryption`. */
export const BROWSER_COOKIE_IMPORT_APP_BOUND_ROW_COPY =
  "can't be read: Chrome 127 and later lock cookies with an app-bound key"

/** The list the Full Disk Access step shows under its body, in order. */
export const BROWSER_COOKIE_IMPORT_FULL_DISK_ACCESS_STEPS: ReadonlyArray<string> = [
  "Open System Settings → Privacy & Security → Full Disk Access.",
  "Turn on Overdeck.",
  "Come back and check again.",
]

/** The muted line under the Full Disk Access steps (PRD D-18). */
export const BROWSER_COOKIE_IMPORT_FULL_DISK_ACCESS_TERMINAL_NOTE =
  "If you started Overdeck from a terminal with pan up, turn on that terminal app instead."

export interface BrowserCookieImportCopyVars {
  /** Source browser name, e.g. "Chrome". */
  readonly browser?: string
  /** Source profile name, e.g. "Default". */
  readonly profile?: string
  /** Entry count for `fileNoValidCookies`. */
  readonly count?: number
  readonly machine?: string
  /** `process.platform` of the server: picks the keyring wording. */
  readonly platform?: string
  /** macOS Keychain item, e.g. "Chrome Safe Storage". */
  readonly keychainService?: string
  /** Policy owner for a policy refusal. */
  readonly organization?: string
  /** Policy file path for a refusal caused by an unreadable policy file. */
  readonly path?: string
  /** Error detail: the policy read error, the profile-name error, or the engine error. */
  readonly detail?: string
}

export interface BrowserCookieImportFailureCopy {
  /** Set for the wait steps and the app-bound blocked step; null for one-line reasons. */
  readonly title: string | null
  readonly body: string
}

const DEFAULT_BROWSER = "the browser"

/** Only the default browser name can start a sentence in lower case ("macOS …" must stay as is). */
const capitalize = (text: string): string =>
  text.startsWith(DEFAULT_BROWSER) ? `T${text.slice(1)}` : text

const copy = (title: string | null, body: string): BrowserCookieImportFailureCopy => ({
  title: title === null ? null : capitalize(title),
  body: capitalize(body),
})

const keychainApprovalCopy = (b: string, vars: BrowserCookieImportCopyVars): BrowserCookieImportFailureCopy => {
  if (vars.platform === "darwin") {
    const service = vars.keychainService ?? `${b} Safe Storage`
    return copy(
      `Allow Keychain access to read ${b}'s cookies`,
      `macOS asks whether Overdeck may use "${service}". Choose Allow, then try again.`,
    )
  }
  if (vars.platform === "win32") {
    return copy(
      `Windows is decrypting ${b}'s cookies`,
      "Windows asks for your sign-in if this account is locked. Approve it, then try again.",
    )
  }
  return copy(
    `Unlock your keyring to read ${b}'s cookies`,
    `${b} keeps its cookie key in the Secret Service (GNOME Keyring or KWallet). Approve the prompt your desktop shows, then try again.`,
  )
}

const policyDeniedCopy = (vars: BrowserCookieImportCopyVars): BrowserCookieImportFailureCopy => {
  if (vars.path !== undefined) {
    const reason = vars.detail ?? "unknown error"
    return copy(null, `Cookie import is off because the policy file ${vars.path} can't be read: ${reason}.`)
  }
  if (vars.organization !== undefined) {
    return copy(null, `${vars.organization} turned off cookie import on this machine.`)
  }
  return copy(
    null,
    "Cookie import is off. Set browser.cookie_import: true in ~/.overdeck/config.yaml to turn it on.",
  )
}

/**
 * The approved copy for a failure reason (PRD §5.13). The title is set for the wait steps
 * (`browserRunning`, the keychain reasons, `needsFullDiskAccess`) and the app-bound blocked step;
 * every other reason is one line. The Full Disk Access step also shows
 * `BROWSER_COOKIE_IMPORT_FULL_DISK_ACCESS_STEPS` and `…_TERMINAL_NOTE` under its body.
 */
export function browserCookieImportFailureCopy(
  reason: BrowserCookieImportFailureReason,
  vars: BrowserCookieImportCopyVars,
): BrowserCookieImportFailureCopy {
  const b = vars.browser ?? DEFAULT_BROWSER
  switch (reason) {
    case "browserRunning":
      return copy(
        `Close ${b} to import its cookies`,
        `${b} locks its cookie file while it runs. Quit ${b}, then check again; you can reopen it when the import is done.`,
      )
    case "needsKeychainApproval":
      return keychainApprovalCopy(b, vars)
    case "keychainItemMissing":
      return copy(
        `${b} has no cookie key in your keyring`,
        `Open ${b} once, sign in to any site, quit it, then try again.`,
      )
    case "keychainUnavailable":
      return copy(
        "Overdeck can't reach your keyring",
        `${b} keeps newer cookies encrypted with a key in the Secret Service. Start your desktop keyring (GNOME Keyring or KWallet), then try again, or import a JSON file instead.`,
      )
    case "needsFullDiskAccess":
      return copy(
        `Allow Full Disk Access so Overdeck can read ${b} cookies`,
        `macOS keeps ${b}'s cookies in a protected folder.`,
      )
    case "appBoundEncryption":
      return copy(
        `${b}'s cookies can't be read on Windows`,
        "Chrome 127 and later lock them with an app-bound key. Import from Firefox or a JSON file instead.",
      )
    case "unsupportedPlatform":
      return copy(null, `Overdeck can't import cookies from ${b} on this system.`)
    case "notInstalled":
      return copy(null, `${b} is not installed on this machine.`)
    case "unknownSource":
      return copy(null, "That browser is no longer available to import from.")
    case "unknownSourceProfile":
      return copy(null, "That browser profile no longer exists.")
    case "readFailed":
      return copy(null, `${b}'s cookie database could not be read.`)
    case "noCookies":
      return copy(
        null,
        `${vars.profile === undefined ? b : `${b} · ${vars.profile}`} has no cookies Overdeck can import.`,
      )
    case "fileTooLarge":
      return copy(null, "The file is larger than 5 MB. Export fewer cookies and try again.")
    case "fileInvalidJson":
      return copy(null, "The file is not valid JSON.")
    case "fileNotArray":
      return copy(
        null,
        'The file must hold a list of cookies: a JSON array, or an object with a "cookies" array.',
      )
    case "fileEmpty":
      return copy(null, "The file has no cookies.")
    case "fileNoValidCookies":
      return copy(
        null,
        vars.count === undefined
          ? "None of the entries in the file is a cookie Overdeck can import."
          : `None of the ${vars.count} entries in the file is a cookie Overdeck can import.`,
      )
    case "policyDenied":
      return policyDeniedCopy(vars)
    case "checkExpired":
      return copy(null, "This import was prepared more than 10 minutes ago. Start it again.")
    case "invalidTarget":
      return copy(null, "Cookies can't be imported into Incognito. Choose another profile.")
    case "profileLimitReached":
      return copy(
        null,
        `You have ${BROWSER_PROFILE_MAX_COUNT} profiles, the most a browser keeps. Delete one first.`,
      )
    case "invalidProfileName":
      return copy(null, vars.detail ?? "Enter a valid name for the profile.")
    case "sessionUnavailable":
      return copy(
        null,
        vars.detail === undefined
          ? "The browser engine could not open the profile."
          : `The browser engine could not open the profile: ${vars.detail}`,
      )
    case "importBusy":
      return copy(null, "Another import into this profile is running. Wait for it to finish.")
  }
}
