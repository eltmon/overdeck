// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/contracts/src/preview.ts @ c60c07ab2a1
//
// PAN-6037 (browser epic PAN-6035, pillar P1): wire contract of the
// server-owned browser host. Ported subset of t3code's preview contract
// (nav status, fixed viewport, host setup, list result, event base) with
// `Preview` renamed to `Browser`, plus the Overdeck types the host adds:
// tab owners, tab lifecycle, engine failure reasons and host status.
// Adaptations: t3code's `TrimmedNonEmptyString` / `NonNegativeInt` /
// `PositiveInt` from `baseSchemas.ts` are local non-empty / Int checks; the
// `download` field of `LoadFailed`, viewport presets, zoom, colour scheme,
// stream close codes and local-server discovery belong to later pillars.
import { Effect, Schema } from "effect"

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const BROWSER_URL_MAX_LENGTH = 2_048

const Url = NonEmptyString.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH))

export const BROWSER_TITLE_MAX_LENGTH = 512
export const truncateBrowserTitle = (title: string) => {
  const cut = title.slice(0, BROWSER_TITLE_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/u, "")
  // Regional indicators pair from the start of a run, so an odd run before the cut splits a flag.
  const indicators = /\p{RI}+$/u.exec(cut)?.[0].length ?? 0
  return indicators % 4 === 2 && /^\p{RI}/u.test(title.slice(cut.length)) ? cut.slice(0, -2) : cut
}

const Title = Schema.String.check(Schema.isMaxLength(BROWSER_TITLE_MAX_LENGTH))

export const BrowserTabId = NonEmptyString.check(Schema.isMaxLength(128))
export type BrowserTabId = typeof BrowserTabId.Type

export const BROWSER_VIEWPORT_MIN_DIMENSION = 240
export const BROWSER_VIEWPORT_MAX_DIMENSION = 3840
export const BROWSER_VIEWPORT_MAX_AREA = 3840 * 2160

const BrowserViewportDimension = Schema.Int.check(
  Schema.isBetween({
    minimum: BROWSER_VIEWPORT_MIN_DIMENSION,
    maximum: BROWSER_VIEWPORT_MAX_DIMENSION,
  }),
)

const viewportAreaFilter = Schema.makeFilter(
  ({ width, height }: { readonly width: number; readonly height: number }) =>
    width * height <= BROWSER_VIEWPORT_MAX_AREA ||
    `Viewport area must not exceed ${BROWSER_VIEWPORT_MAX_AREA} pixels.`,
)

/** Fixed viewport only in P1; t3code's fill/freeform/preset setting arrives with the viewer pillars. */
export const BrowserViewportSize = Schema.Struct({
  width: BrowserViewportDimension,
  height: BrowserViewportDimension,
}).check(viewportAreaFilter)
export type BrowserViewportSize = typeof BrowserViewportSize.Type

export const BrowserNavStatus = Schema.Union([
  Schema.TaggedStruct("Idle", {}),
  Schema.TaggedStruct("Loading", {
    url: Url,
    title: Title,
  }),
  Schema.TaggedStruct("Success", {
    url: Url,
    title: Title,
  }),
  Schema.TaggedStruct("LoadFailed", {
    url: Url,
    title: Title,
    code: Schema.Int,
    description: Schema.String,
  }),
])
export type BrowserNavStatus = typeof BrowserNavStatus.Type

/** Linux system changes the engine needs before it can launch (`sudo pan browser setup`). */
export const BrowserHostSetup = Schema.Struct({
  need: Schema.Literals(["sandbox", "libraries", "engine"]),
  command: Schema.String,
})
export type BrowserHostSetup = typeof BrowserHostSetup.Type

// ── Overdeck additions ────────────────────────────────────────────────────

/** Why the engine cannot start. Every failure carries a message and, when one exists, a fix command. */
export const BROWSER_ENGINE_FAILURE_REASONS = [
  "driver_missing",
  "engine_not_installed",
  "executable_not_found",
  "unsupported_platform",
  "sandbox_blocked",
  "missing_libraries",
  "running_as_root",
  "profile_in_use",
  "resource_pressure",
  "launch_failed",
] as const
export const BrowserEngineFailureReason = Schema.Literals(BROWSER_ENGINE_FAILURE_REASONS)
export type BrowserEngineFailureReason = typeof BrowserEngineFailureReason.Type

/** What a tab belongs to: a conversation, an issue workspace, or nobody. */
export const BrowserTabOwner = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("conversation"), name: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("issue"), issueId: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("floating") }),
])
export type BrowserTabOwner = typeof BrowserTabOwner.Type

/** The built-in profile tabs agents open use: its own cookie jar, apart from the operator's (PAN-6042 D-9). */
export const AGENT_BROWSER_PROFILE_ID = "agents"

/** The agent assigned to drive a tab (PAN-6042 D-17); `label` is "<ISSUE-ID> · <role>" or a conversation title. */
export const BrowserTabAgent = Schema.Struct({
  id: NonEmptyString,
  label: Schema.String,
})
export type BrowserTabAgent = typeof BrowserTabAgent.Type

export const BrowserTabLifecycle = Schema.Union([
  Schema.TaggedStruct("Live", {}),
  /** No page backs the tab: `restored` after a server restart or engine loss, `freed` by Memory Saver. */
  Schema.TaggedStruct("Unloaded", {
    reason: Schema.Literals(["restored", "freed"]),
  }),
  /** The renderer crashed repeatedly; auto-reload stopped until the tab is loaded again. */
  Schema.TaggedStruct("Crashed", {
    url: Url,
    crashCount: PositiveInt,
  }),
  /** The engine could not be relaunched; the tab waits for a manual load. */
  Schema.TaggedStruct("Unavailable", {
    reason: BrowserEngineFailureReason,
    message: Schema.String,
    fixCommand: Schema.optional(Schema.String),
  }),
])
export type BrowserTabLifecycle = typeof BrowserTabLifecycle.Type

export const BrowserTabSnapshot = Schema.Struct({
  tabId: BrowserTabId,
  owner: BrowserTabOwner,
  /** Fixed at open. */
  profileId: NonEmptyString,
  navStatus: BrowserNavStatus,
  lifecycle: BrowserTabLifecycle,
  canGoBack: Schema.Boolean,
  canGoForward: Schema.Boolean,
  viewport: BrowserViewportSize,
  /** Excluded from default listings. */
  hidden: Schema.Boolean,
  /** Set when the tab was adopted from a popup the opener tab opened. */
  openerTabId: Schema.optional(BrowserTabId),
  /** The agent assigned to the tab, or null. Rows written before PAN-6042 decode to null. */
  agent: Schema.NullOr(BrowserTabAgent).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  createdAt: Schema.String,
  updatedAt: Schema.String,
})
export type BrowserTabSnapshot = typeof BrowserTabSnapshot.Type

export const BrowserTabListResult = Schema.Struct({
  tabs: Schema.Array(BrowserTabSnapshot),
  /** Identifies the current server process so revision resets are safe. */
  serverEpoch: NonEmptyString,
  revision: NonNegativeInt,
})
export type BrowserTabListResult = typeof BrowserTabListResult.Type

const BrowserTabEventBaseSchema = Schema.Struct({
  tabId: BrowserTabId,
  createdAt: Schema.String,
  serverEpoch: NonEmptyString,
  /** Monotonic server state revision shared with BrowserTabListResult. */
  revision: PositiveInt,
})

const BrowserTabOpenedEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("opened"),
  snapshot: BrowserTabSnapshot,
})

const BrowserTabNavigatedEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("navigated"),
  snapshot: BrowserTabSnapshot,
})

const BrowserTabFailedEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("failed"),
  url: Url,
  title: Title,
  code: Schema.Int,
  description: Schema.String,
})

const BrowserTabClosedEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("closed"),
})

const BrowserTabLifecycleEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("lifecycle"),
  lifecycle: BrowserTabLifecycle,
})

/** The tab's assigned agent changed (PAN-6042 D-17); `snapshot.agent` is the new one or null. */
const BrowserTabAgentEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("agent"),
  snapshot: BrowserTabSnapshot,
})

/** A popup the opener tab (`tabId`) opened was closed instead of adopted. */
const BrowserTabPopupBlockedEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("popupBlocked"),
  reason: Schema.Literals(["tab_limit_reached", "denied_scheme"]),
  url: Schema.optional(Schema.String),
})

export const BrowserTabEvent = Schema.Union([
  BrowserTabOpenedEvent,
  BrowserTabNavigatedEvent,
  BrowserTabFailedEvent,
  BrowserTabClosedEvent,
  BrowserTabLifecycleEvent,
  BrowserTabPopupBlockedEvent,
  BrowserTabAgentEvent,
])
export type BrowserTabEvent = typeof BrowserTabEvent.Type

export const BrowserHostStatus = Schema.Struct({
  serverEpoch: NonEmptyString,
  engine: Schema.Union([
    Schema.Struct({
      ok: Schema.Literal(true),
      provider: Schema.Literals(["bundled", "external"]),
      executablePath: Schema.String,
      version: Schema.NullOr(Schema.String),
      running: Schema.Boolean,
      sandbox: Schema.Boolean,
    }),
    Schema.Struct({
      ok: Schema.Literal(false),
      reason: BrowserEngineFailureReason,
      message: Schema.String,
      fixCommand: Schema.NullOr(Schema.String),
      libraries: Schema.optional(Schema.Array(Schema.String)),
    }),
  ]),
  warnings: Schema.Array(Schema.Literals(["no_fonts"])),
  tabs: Schema.Struct({
    total: NonNegativeInt,
    live: NonNegativeInt,
    maxTabs: PositiveInt,
  }),
  memorySaver: Schema.Struct({
    enabled: Schema.Boolean,
    idleHours: PositiveInt,
  }),
})
export type BrowserHostStatus = typeof BrowserHostStatus.Type
