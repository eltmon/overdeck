// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/contracts/src/browserProfile.ts @ 0ac6e29b503ebbb96b3be2fba763e0fd1699b6bb
//
// PAN-6044 adaptations: kinds add `ephemeral`, `imported` and `managed` (the approved design's
// table); the built-in incognito profile has kind `ephemeral`; scope, identity, site settings,
// permission requests and certificate failures are Overdeck additions. t3code's
// `TrimmedNonEmptyString` from `baseSchemas.ts` is a local copy below (synchronous
// `SchemaTransformation.transform`, which this repo's Effect version provides); `resolveBrowserProfiles`
// and `findBrowserProfile` are not ported (the server resolves profiles, §5.4 of the PRD).
import { Schema, SchemaTransformation } from "effect"

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

// Hermes copies the string on every `trim()`, even when nothing changes.
// Returning the original keeps repeated IDs shared after decode.
const trim = (value: string) => {
  const trimmed = value.trim()
  return trimmed.length === value.length ? value : trimmed
}

const TrimmedString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({ decode: trim, encode: trim }),
  ),
)
// `make` and encode see untrimmed values; `isNonEmpty` would accept whitespace that encodes to an invalid empty string.
const isNonBlank = Schema.makeFilter((value: string) => value.trim().length > 0, {
  expected: "a non-blank string",
})
const TrimmedNonEmptyString = TrimmedString.check(isNonBlank)

export const BROWSER_PROFILE_NAME_MAX_LENGTH = 48
/** User and imported profiles; managed and built-in profiles do not count. */
export const BROWSER_PROFILE_MAX_COUNT = 24

/** Control characters could collide with client cache-key delimiters and select another partition. */
export const BrowserProfileId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
)
export type BrowserProfileId = typeof BrowserProfileId.Type

export const BrowserProfileName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(BROWSER_PROFILE_NAME_MAX_LENGTH),
)
export type BrowserProfileName = typeof BrowserProfileName.Type

export const BrowserProfileKind = Schema.Literals(["persistent", "ephemeral", "imported", "managed"])
export type BrowserProfileKind = typeof BrowserProfileKind.Type

export const DEFAULT_BROWSER_PROFILE_ID: BrowserProfileId = "default"
export const INCOGNITO_BROWSER_PROFILE_ID: BrowserProfileId = "incognito"
/** The built-in profile tabs agents open use: its own cookie jar, apart from the operator's (PAN-6042 D-9). */
export const AGENT_BROWSER_PROFILE_ID: BrowserProfileId = "agents"

export const BUILT_IN_BROWSER_PROFILES: ReadonlyArray<{
  readonly id: BrowserProfileId
  readonly name: string
  readonly kind: BrowserProfileKind
}> = [
  { id: DEFAULT_BROWSER_PROFILE_ID, name: "Default", kind: "persistent" },
  { id: INCOGNITO_BROWSER_PROFILE_ID, name: "Incognito", kind: "ephemeral" },
  { id: AGENT_BROWSER_PROFILE_ID, name: "Agents", kind: "persistent" },
]

export function isBuiltInBrowserProfileId(id: string): boolean {
  return BUILT_IN_BROWSER_PROFILES.some((profile) => profile.id === id)
}

/** Config `browser.profile_scope`: UI "Shared Default", "One per project", "One per workspace". */
export const BrowserProfileScope = Schema.Literals(["shared", "project", "workspace"])
export type BrowserProfileScope = typeof BrowserProfileScope.Type

/** Config `browser.identity`: UI "Standard" and "Chrome-compatible". */
export const BrowserIdentityMode = Schema.Literals(["standard", "chrome"])
export type BrowserIdentityMode = typeof BrowserIdentityMode.Type

/** A scope whose new tabs use a bound profile. */
export const BrowserProfileBindingScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project"), projectKey: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("issue"), issueId: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("conversation"), name: NonEmptyString }),
])
export type BrowserProfileBindingScope = typeof BrowserProfileBindingScope.Type

/** Where an imported profile came from (set by P9). */
export const BrowserProfileSource = Schema.Struct({
  browserFamily: Schema.String,
  profileName: Schema.String,
  importedAt: Schema.String,
})
export type BrowserProfileSource = typeof BrowserProfileSource.Type

export const BrowserProfileView = Schema.Struct({
  id: BrowserProfileId,
  name: Schema.String,
  kind: BrowserProfileKind,
  builtIn: Schema.Boolean,
  /** Imported profiles only. */
  source: Schema.NullOr(BrowserProfileSource),
  /** Managed profiles only: whose profile it is. */
  owner: Schema.NullOr(BrowserProfileBindingScope),
  /** Scopes whose new tabs use this profile. */
  bindings: Schema.Array(BrowserProfileBindingScope),
  /** Null when the cookie count cannot be read. */
  cookies: Schema.NullOr(Schema.Int),
  openTabs: Schema.Int,
  /** Null for built-ins. */
  createdAt: Schema.NullOr(Schema.String),
})
export type BrowserProfileView = typeof BrowserProfileView.Type

export const BrowserProfileList = Schema.Struct({
  profiles: Schema.Array(BrowserProfileView),
  defaultProfileId: BrowserProfileId,
  scope: BrowserProfileScope,
  identity: BrowserIdentityMode,
  limits: Schema.Struct({ maxProfiles: Schema.Int, nameMaxLength: Schema.Int }),
})
export type BrowserProfileList = typeof BrowserProfileList.Type

export const BROWSER_SITE_PERMISSIONS = [
  "camera",
  "microphone",
  "geolocation",
  "notifications",
  "clipboard-read",
] as const
export const BrowserSitePermission = Schema.Literals(BROWSER_SITE_PERMISSIONS)
export type BrowserSitePermission = typeof BrowserSitePermission.Type

/** No stored decision means "Ask". */
export const BrowserSitePermissionDecision = Schema.Literals(["allow", "block"])
export type BrowserSitePermissionDecision = typeof BrowserSitePermissionDecision.Type

export const BrowserAppearance = Schema.Literals(["system", "light", "dark"])
export type BrowserAppearance = typeof BrowserAppearance.Type

export const BROWSER_ZOOM_PERCENTS = [
  25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500,
] as const

export const BrowserSitePermissionRow = Schema.Struct({
  origin: Schema.String,
  permission: BrowserSitePermission,
  decision: BrowserSitePermissionDecision,
  updatedAt: Schema.String,
})
export type BrowserSitePermissionRow = typeof BrowserSitePermissionRow.Type

export const BrowserSiteDisplayRow = Schema.Struct({
  site: Schema.String,
  zoomPercent: Schema.NullOr(Schema.Int),
  appearance: Schema.NullOr(BrowserAppearance),
  updatedAt: Schema.String,
})
export type BrowserSiteDisplayRow = typeof BrowserSiteDisplayRow.Type

export const BrowserTrustedCertificate = Schema.Struct({
  id: Schema.String,
  origin: Schema.String,
  error: Schema.String,
  fingerprint256: Schema.String,
  /** Base64 SHA-256 of the certificate's SubjectPublicKeyInfo: what Chromium checks (its SPKI list). */
  spki256: Schema.String,
  issuer: Schema.String,
  subject: Schema.String,
  validTo: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
})
export type BrowserTrustedCertificate = typeof BrowserTrustedCertificate.Type

export const BrowserSiteSettings = Schema.Struct({
  profileId: BrowserProfileId,
  permissions: Schema.Array(BrowserSitePermissionRow),
  display: Schema.Array(BrowserSiteDisplayRow),
  certificates: Schema.Array(BrowserTrustedCertificate),
})
export type BrowserSiteSettings = typeof BrowserSiteSettings.Type

/** A main-frame load that failed with a certificate error (P8b renders `pane.cert-error`). */
export const BrowserCertificateError = Schema.Struct({
  url: Schema.String,
  origin: Schema.String,
  /** e.g. "ERR_CERT_AUTHORITY_INVALID". */
  error: Schema.String,
  /** -202, -200, -201, or Chromium's code for other certificate errors. */
  code: Schema.Int,
  trustable: Schema.Boolean,
  /** Why `trustable` is false. */
  reason: Schema.NullOr(Schema.String),
  issuer: Schema.NullOr(Schema.String),
  subject: Schema.NullOr(Schema.String),
  validFrom: Schema.NullOr(Schema.String),
  validTo: Schema.NullOr(Schema.String),
  /** Lowercase hex, no colons. */
  fingerprint256: Schema.NullOr(Schema.String),
  /** Base64 SHA-256 of the SubjectPublicKeyInfo; trusting binds Chromium to exactly this key. */
  spki256: Schema.NullOr(Schema.String),
})
export type BrowserCertificateError = typeof BrowserCertificateError.Type

/** One pending permission ask (P8b renders `pane.permission`). */
export const BrowserPermissionRequest = Schema.Struct({
  requestId: Schema.String,
  origin: Schema.String,
  permission: BrowserSitePermission,
  requestedAt: Schema.String,
  platformNote: Schema.NullOr(Schema.String),
})
export type BrowserPermissionRequest = typeof BrowserPermissionRequest.Type
