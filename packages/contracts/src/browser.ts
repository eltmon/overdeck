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

import { BrowserAppearance, BrowserCertificateError, BrowserPermissionRequest } from "./browser-profile"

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

// ── PAN-6039 (P3): viewport setting, favicon and PDF fields ────────────────
// The preset table (labels, sizes, categories) lives in browser-chrome.ts; the ids and
// the setting live here because the tab snapshot carries the setting.

/** t3code's 17 device presets (Chromium DevTools order) plus Orca's three desktop widths. */
export const BROWSER_VIEWPORT_PRESET_IDS = [
  "iphone-se",
  "iphone-xr",
  "iphone-12-pro",
  "iphone-14-pro-max",
  "pixel-7",
  "samsung-galaxy-s8-plus",
  "samsung-galaxy-s20-ultra",
  "ipad-mini",
  "ipad-air",
  "ipad-pro",
  "surface-pro-7",
  "surface-duo",
  "galaxy-z-fold-5",
  "asus-zenbook-fold",
  "samsung-galaxy-a51-71",
  "nest-hub",
  "nest-hub-max",
  "laptop",
  "laptop-small",
  "desktop",
] as const
export const BrowserViewportPresetId = Schema.Literals(BROWSER_VIEWPORT_PRESET_IDS)
export type BrowserViewportPresetId = typeof BrowserViewportPresetId.Type

export const BrowserViewportOrientation = Schema.Literals(["portrait", "landscape"])
export type BrowserViewportOrientation = typeof BrowserViewportOrientation.Type

/**
 * How a tab sizes its page: `Fill` follows the controller's pane (P2), `Preset` a device in
 * the given orientation, `Freeform` a fixed size. `fixedViewportSize` (browser-chrome.ts)
 * turns a setting into a size.
 */
export const BrowserViewportSetting = Schema.Union([
  Schema.TaggedStruct("Fill", {}),
  Schema.TaggedStruct("Preset", {
    presetId: BrowserViewportPresetId,
    orientation: BrowserViewportOrientation,
  }),
  Schema.TaggedStruct("Freeform", {
    width: BrowserViewportDimension,
    height: BrowserViewportDimension,
  }).check(viewportAreaFilter),
])
export type BrowserViewportSetting = typeof BrowserViewportSetting.Type

/** Longest favicon a snapshot carries: a PNG data URL of a small icon. */
export const BROWSER_FAVICON_MAX_DATA_URL = 8_192

const FaviconDataUrl = Schema.String.check(
  Schema.isMaxLength(BROWSER_FAVICON_MAX_DATA_URL),
  Schema.isStartingWith("data:image/png;base64,"),
)

/** The PDF a tab shows (CP-P): the document URL and the file name to save it under. */
export const BrowserTabPdf = Schema.Struct({
  url: Url,
  fileName: NonEmptyString.check(Schema.isMaxLength(255)),
})
export type BrowserTabPdf = typeof BrowserTabPdf.Type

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
  "launch_failed",
  "engine_installing",
] as const
export const BrowserEngineFailureReason = Schema.Literals(BROWSER_ENGINE_FAILURE_REASONS)
export type BrowserEngineFailureReason = typeof BrowserEngineFailureReason.Type

/** PAN-6336: why an engine install job started. */
export const BrowserEngineInstallTrigger = Schema.Literals(["first-use", "button", "boot"])
export type BrowserEngineInstallTrigger = typeof BrowserEngineInstallTrigger.Type

/** PAN-6336: the browser engine install job on the machine that answers. */
export const BrowserEngineInstall = Schema.Union([
  Schema.TaggedStruct("Idle", {}),
  Schema.TaggedStruct("Running", {
    trigger: BrowserEngineInstallTrigger,
    startedAt: Schema.String,
    /** 0-100 once the download prints progress, else null. */
    progress: Schema.NullOr(NonNegativeInt),
  }),
  Schema.TaggedStruct("Succeeded", {
    trigger: BrowserEngineInstallTrigger,
    startedAt: Schema.String,
    finishedAt: Schema.String,
    /** Root-only host setup still needed (Linux), in one sentence; null when none. */
    followUp: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("Failed", {
    trigger: BrowserEngineInstallTrigger,
    startedAt: Schema.String,
    finishedAt: Schema.String,
    message: Schema.String,
  }),
])
export type BrowserEngineInstall = typeof BrowserEngineInstall.Type

/** What a tab belongs to: a conversation, an issue workspace, or nobody. */
export const BrowserTabOwner = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("conversation"), name: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("issue"), issueId: NonEmptyString }),
  /** PAN-6039 D-18: a floating pane's tabs share its `group`; two floating owners match iff their groups are equal. */
  Schema.Struct({
    kind: Schema.Literal("floating"),
    group: Schema.optional(NonEmptyString.check(Schema.isMaxLength(128))),
  }),
])
export type BrowserTabOwner = typeof BrowserTabOwner.Type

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

/**
 * PAN-6047: where a tab's traffic leaves from. `local`: this machine. `linked`: a linked machine,
 * reached through its network; `label` is the link's label (display only; the environment id is
 * the identity).
 */
export const BrowserExecutionHost = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("local") }),
  Schema.Struct({ kind: Schema.Literal("linked"), environmentId: NonEmptyString, label: Schema.String }),
])
export type BrowserExecutionHost = typeof BrowserExecutionHost.Type

export const LOCAL_BROWSER_EXECUTION_HOST: BrowserExecutionHost = { kind: "local" }

/** PAN-6050: where a tab's page lives, the server's Chromium (streamed) or a desktop `<webview>` (native). */
export const BrowserTabRender = Schema.Literals(["server", "desktop"])
export type BrowserTabRender = typeof BrowserTabRender.Type

export const BrowserTabSnapshot = Schema.Struct({
  tabId: BrowserTabId,
  owner: BrowserTabOwner,
  /** Fixed at open. */
  profileId: NonEmptyString,
  /** PAN-6047: where the tab's traffic leaves from. Rows written before PAN-6047 decode to local. */
  executionHost: BrowserExecutionHost.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ kind: "local" as const }))),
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
  /** PAN-6044: the main frame failed to load with a certificate error. */
  certificateError: Schema.optional(BrowserCertificateError),
  /** PAN-6044: a page asked for a site permission and waits for an answer. */
  permissionRequest: Schema.optional(BrowserPermissionRequest),
  // PAN-6039 (P3) chrome fields; absent means the default noted on each.
  /** Absent: Fill. */
  viewportSetting: Schema.optional(BrowserViewportSetting),
  /** The page zoom of the tab's site, in percent. Absent: 100. */
  zoomPercent: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 25, maximum: 500 }))),
  /** Absent: system. */
  appearance: Schema.optional(BrowserAppearance),
  /** The tab's media is muted (persisted). Absent: false. */
  muted: Schema.optional(Schema.Boolean),
  /** The page is playing unmuted media. Absent: false. */
  audible: Schema.optional(Schema.Boolean),
  /** The page's icon as a PNG data URL. Absent or null: none. */
  favicon: Schema.optional(Schema.NullOr(FaviconDataUrl)),
  /** The PDF the tab shows. Absent or null: not a PDF. */
  pdf: Schema.optional(Schema.NullOr(BrowserTabPdf)),
  /** PAN-6050 D-2: decided at open, live only (never persisted). Absent: server. */
  render: Schema.optional(BrowserTabRender),
  /** PAN-6050 §5: a one-line notice about the render choice, such as the desktop not attaching. Live only. */
  renderNotice: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  createdAt: Schema.String,
  updatedAt: Schema.String,
})
export type BrowserTabSnapshot = typeof BrowserTabSnapshot.Type

/** PAN-6050: a snapshot's render mode; an absent `render` is a streamed tab. */
export function browserTabRenderOf(snapshot: Pick<BrowserTabSnapshot, "render">): BrowserTabRender {
  return snapshot.render ?? "server"
}

export const BrowserTabListResult = Schema.Struct({
  tabs: Schema.Array(BrowserTabSnapshot),
  /** Identifies the current server process so revision resets are safe. */
  serverEpoch: NonEmptyString,
  revision: NonNegativeInt,
  /** PAN-6047: with an issue or conversation filter, where that owner's new tabs browse from by default. */
  defaultExecutionHost: Schema.optional(BrowserExecutionHost),
})
export type BrowserTabListResult = typeof BrowserTabListResult.Type

/** PAN-7711: why a tab must not be closed without a person; `unknown`: its page did not answer. */
export const BrowserTabUse = Schema.Literals(["screen", "agent", "loading", "typing", "audio", "unknown"])
export type BrowserTabUse = typeof BrowserTabUse.Type

/** PAN-7711: one row of the list of all open tabs. */
export const BrowserOpenTab = Schema.Struct({
  tabId: BrowserTabId,
  url: Schema.NullOr(Schema.String),
  title: Schema.String,
  owner: BrowserTabOwner,
  /** The title of the conversation or issue, when Overdeck knows it. */
  ownerTitle: Schema.NullOr(Schema.String),
  /** `finished`: an archived conversation or a closed issue. */
  work: Schema.Literals(["finished", "open", "unknown"]),
  finishedAt: Schema.NullOr(Schema.String),
  openedAt: Schema.String,
  loaded: Schema.Boolean,
  hidden: Schema.Boolean,
  use: Schema.NullOr(BrowserTabUse),
  /** Overdeck may close it to make room: finished work, not in use. Decided by the server only. */
  closable: Schema.Boolean,
})
export type BrowserOpenTab = typeof BrowserOpenTab.Type

/** PAN-7711: `GET /api/browser/open-tabs`; closable tabs first, the oldest first in each group. */
export const BrowserOpenTabs = Schema.Struct({
  maxTabs: PositiveInt,
  tabs: Schema.Array(BrowserOpenTab),
})
export type BrowserOpenTabs = typeof BrowserOpenTabs.Type

/** PAN-7711: the answer of the button that closes the tabs of finished work. */
export const BrowserFinishedTabsClosed = Schema.Struct({
  closed: Schema.Array(Schema.String),
  /** In use, or their work is open again. */
  kept: Schema.Array(Schema.String),
})
export type BrowserFinishedTabsClosed = typeof BrowserFinishedTabsClosed.Type

/** PAN-7711: a tab that Overdeck closed because its work was finished; the History sheet can reopen it. */
export const BrowserClosedTab = Schema.Struct({
  closedTabId: NonEmptyString,
  /** A local document is a `file:///` address. */
  url: Schema.String,
  title: Schema.String,
  profileId: NonEmptyString,
  closedAt: Schema.String,
  executionHost: BrowserExecutionHost,
})
export type BrowserClosedTab = typeof BrowserClosedTab.Type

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

/** PAN-6044: the tab's certificate failure or pending permission ask changed; null clears it. */
const BrowserTabSiteStateEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("siteState"),
  certificateError: Schema.NullOr(BrowserCertificateError),
  permissionRequest: Schema.NullOr(BrowserPermissionRequest),
})

/** PAN-6039: a chrome field of the tab changed; the snapshot (`opened`/`navigated`, tab list) carries the values. */
const BrowserTabChromeEvent = Schema.Struct({
  ...BrowserTabEventBaseSchema.fields,
  type: Schema.Literal("chrome"),
})

export const BrowserTabEvent = Schema.Union([
  BrowserTabOpenedEvent,
  BrowserTabNavigatedEvent,
  BrowserTabFailedEvent,
  BrowserTabClosedEvent,
  BrowserTabLifecycleEvent,
  BrowserTabPopupBlockedEvent,
  BrowserTabAgentEvent,
  BrowserTabSiteStateEvent,
  BrowserTabChromeEvent,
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
  /** PAN-6336: the engine install job; absent when the host has no installer. */
  install: Schema.optional(BrowserEngineInstall),
})
export type BrowserHostStatus = typeof BrowserHostStatus.Type
