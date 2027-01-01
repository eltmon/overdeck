// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/contracts/src/previewAutomation.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6): wire contract of agent browser
// control (`/api/browser/agent/*`, the `browser_*` MCP tools and the
// `pan browser` agent verbs). Port of t3code's `PreviewAutomationTabTargetInput`
// through `PreviewAutomationSnapshotMetadata` with `PreviewAutomation` renamed
// to `BrowserAutomation`. Dropped: the V1 operation list, recording, host,
// broker, request/response, stream and error-class types, the
// `environment-port` navigate target (P11) and `profileId` on open (by
// default an agent gets the separate `agents` profile without the operator's
// sign-ins, or the profile bound to its project or workspace, PRD D-9).
// Adaptations (PRD §5.1): one element target union `{ref} | {selector} |
// {find} | {x,y}` replaces t3code's `selector` / `locator` / `x` / `y` fields,
// and drag's `source` and `target` are both that union; 22 actions instead of
// 8; every timeout is capped at 50 000 ms (PRD D-19, the MCP `WAIT_CHUNK_MS`)
// instead of 60 000, the flat act input included; navigate carries
// `goto | back | forward | reload`; wait adds `state`, `load`, `url` and `fn`;
// the snapshot adds the Orca flags, a `delta` answer and the `untrusted`
// marker. Overdeck additions: effects, query, screenshot, tab summary,
// agent-access settings and the error codes of PRD D-24.
import { Schema } from "effect"

import { BrowserNote } from "./browser-design"
import {
  BROWSER_URL_MAX_LENGTH,
  BROWSER_VIEWPORT_MAX_AREA,
  BROWSER_VIEWPORT_MAX_DIMENSION,
  BROWSER_VIEWPORT_MIN_DIMENSION,
  BrowserTabId,
  BrowserTabOwner,
  BrowserViewportOrientation,
  BrowserViewportPresetId,
  BrowserViewportSetting,
} from "./browser"
import { BrowserDownloadItem } from "./browser-chrome"

// ── Constants ─────────────────────────────────────────────────────────────

/** Longest any agent browser call may wait (PRD D-19; equals `WAIT_CHUNK_MS` in `src/lib/mcp/tool.ts`). */
export const BROWSER_AUTOMATION_MAX_TIMEOUT_MS = 50_000
/** Default action and navigation timeout (PRD D-19). */
export const BROWSER_AUTOMATION_DEFAULT_TIMEOUT_MS = 15_000
/** Longest `browser_evaluate` expression and largest evaluate answer (t3code `MAX_EVALUATION_BYTES`). */
export const BROWSER_AUTOMATION_MAX_EVALUATION_BYTES = 64_000
/** Most files one upload may set. */
export const BROWSER_AUTOMATION_MAX_UPLOAD_PATHS = 20

const TrimmedNonEmptyString = Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty())
const NonBlankString = Schema.String.check(
  Schema.makeFilter((value: string) => value.trim().length > 0 || "Expected a non-blank string."),
)

const BoundedUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH))
const URL_GUIDANCE = "Absolute http(s) URL, or about:blank."
const OptionalTimeoutMs = Schema.optional(
  Schema.Int.check(Schema.isGreaterThan(0)).check(
    Schema.isLessThanOrEqualTo(BROWSER_AUTOMATION_MAX_TIMEOUT_MS),
  ),
).annotate({ description: "Default 15000. At most 50000." })
const OptionalExpectUrl = Schema.optional(BoundedUrl).annotate({
  description: "Refuse the step when the tab's URL is not exactly this.",
})

/** A measured viewport; Fill can measure below the selectable minimum (t3code `PreviewRenderedViewportSize`). */
export const BrowserRenderedViewportSize = Schema.Struct({
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
})
export type BrowserRenderedViewportSize = typeof BrowserRenderedViewportSize.Type

// ── Tab target ────────────────────────────────────────────────────────────

export const BrowserAutomationTabTargetFields = {
  tabId: Schema.optional(BrowserTabId),
}

export const BrowserAutomationTabTargetInput = Schema.Struct(BrowserAutomationTabTargetFields)
export type BrowserAutomationTabTargetInput = typeof BrowserAutomationTabTargetInput.Type

/** Who drives a tab: an agent, a person in a browser pane, or nobody. */
export const BrowserAutomationTabOwner = Schema.Literals(["agent", "human", "unclaimed"])
export type BrowserAutomationTabOwner = typeof BrowserAutomationTabOwner.Type

/** The agent assigned to a tab (PRD D-15 label). */
export const BrowserAutomationAgent = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: Schema.String,
})
export type BrowserAutomationAgent = typeof BrowserAutomationAgent.Type

const VISIBLE_DESCRIPTION = "True while a person has this tab open in a dashboard browser pane."

/** Why the tab shows the browser's error page instead of the page it tried to load. */
export const BrowserAutomationLoadError = Schema.Struct({
  url: Schema.String,
  code: Schema.Int,
  description: Schema.String,
})
export type BrowserAutomationLoadError = typeof BrowserAutomationLoadError.Type

/** One in-scope tab, as `browser_tabs` lists it. */
export const BrowserAutomationTabSummary = Schema.Struct({
  tabId: BrowserTabId,
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  owner: BrowserTabOwner,
  profileId: Schema.String,
  hidden: Schema.Boolean,
  visible: Schema.Boolean.annotate({ description: VISIBLE_DESCRIPTION }),
  agent: Schema.NullOr(BrowserAutomationAgent),
  openerTabId: Schema.optional(BrowserTabId),
  openedByCaller: Schema.Boolean,
})
export type BrowserAutomationTabSummary = typeof BrowserAutomationTabSummary.Type

/** One in-scope tab's unsent Design Mode notes (PAN-6041), as `browser_annotations` reads them. */
export const BrowserAutomationTabNotes = Schema.Struct({
  tabId: BrowserTabId,
  url: Schema.String,
  title: Schema.String,
  notes: Schema.Array(BrowserNote),
  /** The notes as Design Feedback markdown, page details included. */
  markdown: Schema.String,
})
export type BrowserAutomationTabNotes = typeof BrowserAutomationTabNotes.Type

export const BrowserAutomationNotes = Schema.Struct({
  tabs: Schema.Array(BrowserAutomationTabNotes),
})
export type BrowserAutomationNotes = typeof BrowserAutomationNotes.Type

export const BrowserAutomationDialogState = Schema.Struct({
  type: Schema.String,
  message: Schema.String,
  defaultValue: Schema.String,
  authChallengeId: Schema.optional(Schema.String),
})
export type BrowserAutomationDialogState = typeof BrowserAutomationDialogState.Type

export const BrowserAutomationFileChooserState = Schema.Struct({
  multiple: Schema.Boolean,
  accept: Schema.String,
})
export type BrowserAutomationFileChooserState = typeof BrowserAutomationFileChooserState.Type

/**
 * A passkey request the page is waiting on (PAN-6046 PRD §5.9). `message` says what to do:
 * ask the user, or cancel it with `browser_dialog accept:false`.
 */
export const BrowserAutomationPasskeyRequest = Schema.Struct({
  origin: Schema.String,
  message: Schema.String,
})
export type BrowserAutomationPasskeyRequest = typeof BrowserAutomationPasskeyRequest.Type

// ── Agent environment (PAN-6043 P7, PRD D-7, D-18) ────────────────────────
// Defined here, not in browser-observe.ts, so the status below can carry it
// without an import cycle (browser-observe.ts imports this module).

/** Agent media features of one tab; null clears a feature. `prefers-color-scheme` stays with browser_set_appearance. */
export const BrowserAgentMedia = Schema.Struct({
  reducedMotion: Schema.optional(Schema.NullOr(Schema.Literals(["reduce", "no-preference"]))),
  forcedColors: Schema.optional(Schema.NullOr(Schema.Literals(["active", "none"]))),
  contrast: Schema.optional(Schema.NullOr(Schema.Literals(["more", "less", "no-preference"]))),
  type: Schema.optional(Schema.NullOr(Schema.Literals(["screen", "print"]))),
})
export type BrowserAgentMedia = typeof BrowserAgentMedia.Type

export const BrowserAgentGeolocation = Schema.Struct({
  latitude: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  longitude: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  accuracy: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type BrowserAgentGeolocation = typeof BrowserAgentGeolocation.Type

/** What an agent changed or started on a tab, as `browser_status` reports it (PRD D-18). */
export const BrowserAgentEnvironment = Schema.Struct({
  offline: Schema.Boolean,
  /** Header names only; values are never echoed. */
  headers: Schema.Array(Schema.String),
  geolocation: Schema.NullOr(
    Schema.Struct({ latitude: Schema.Finite, longitude: Schema.Finite, accuracy: Schema.Finite }),
  ),
  /** Only the origin the credentials answer; the username and password are never echoed. */
  credentials: Schema.NullOr(Schema.Struct({ origin: Schema.String })),
  media: Schema.NullOr(BrowserAgentMedia),
  interceptRules: Schema.Int,
  capture: Schema.NullOr(Schema.Struct({ startedAt: Schema.String, entries: Schema.Int })),
  recording: Schema.NullOr(Schema.Struct({ startedAt: Schema.String })),
})
export type BrowserAgentEnvironment = typeof BrowserAgentEnvironment.Type

export const BrowserAutomationStatus = Schema.Struct({
  tabId: Schema.NullOr(BrowserTabId),
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  visible: Schema.optional(Schema.Boolean.annotate({ description: VISIBLE_DESCRIPTION })),
  loadError: Schema.optional(BrowserAutomationLoadError),
  control: Schema.optional(
    Schema.Struct({
      owner: BrowserAutomationTabOwner,
      ownedByCaller: Schema.Boolean,
      agent: Schema.NullOr(BrowserAutomationAgent),
      generation: Schema.Number,
    }),
  ),
  dialog: Schema.optional(Schema.NullOr(BrowserAutomationDialogState)),
  fileChooser: Schema.optional(Schema.NullOr(BrowserAutomationFileChooserState)),
  passkeyRequest: Schema.optional(Schema.NullOr(BrowserAutomationPasskeyRequest)),
  viewportSetting: Schema.optional(BrowserViewportSetting),
  viewport: Schema.optional(BrowserRenderedViewportSize),
  profileId: Schema.optional(Schema.String),
  /** PAN-6050: `desktop` when the tab renders in the desktop app (some tools need `server`). */
  render: Schema.optional(Schema.Literals(["server", "desktop"])),
  /** The tab's downloads. Omitted for an agent on a tab of another profile (PRD D-13). */
  downloads: Schema.optional(Schema.Array(BrowserDownloadItem)),
  environment: Schema.optional(BrowserAgentEnvironment),
  tabs: Schema.Array(BrowserAutomationTabSummary),
})
export type BrowserAutomationStatus = typeof BrowserAutomationStatus.Type

// ── Tabs ──────────────────────────────────────────────────────────────────

export const BrowserAutomationDialogInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  accept: Schema.Boolean,
  promptText: Schema.optional(Schema.String),
  authChallengeId: Schema.optional(Schema.String),
})
export type BrowserAutomationDialogInput = typeof BrowserAutomationDialogInput.Type

/**
 * PAN-6047 WI-22 (T3-30): a port of the owner's environment. It resolves to
 * `<protocol>://localhost:<port><path>` on the owner's default execution host, so on a linked owner
 * it reaches that machine's port.
 */
export const BrowserAutomationEnvironmentPortTarget = Schema.Struct({
  kind: Schema.Literal("environment-port"),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })).annotate({
    description: "The dev server's port, as browser_dev_servers lists it.",
  }),
  protocol: Schema.optional(Schema.Literals(["http", "https"])).annotate({ description: "Default http." }),
  path: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH), Schema.isStartingWith("/")),
  ).annotate({ description: "Starts with /. Default /." }),
})
export type BrowserAutomationEnvironmentPortTarget = typeof BrowserAutomationEnvironmentPortTarget.Type

export const BrowserAutomationOpenInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  url: Schema.optional(BoundedUrl).annotate({
    description: `First page URL. ${URL_GUIDANCE} Omit to open a blank tab.`,
  }),
  target: Schema.optional(BrowserAutomationEnvironmentPortTarget).annotate({
    description: "Open a port of your environment instead of a url (not with url).",
  }),
  show: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Show the tab in the operator's dashboard. Default true for a new tab, false when reusing one.",
    }),
  ),
  reuse: Schema.optional(
    Schema.Boolean.annotate({
      description: "Reuse `tabId`, or your current tab. Default true. False makes a new tab.",
    }),
  ),
  owner: Schema.optional(BrowserTabOwner).annotate({
    description: "Operator only. Agents' tabs belong to their issue or conversation.",
  }),
  // PAN-6050 (P14 D-2 rule 5): only "server" can be asked for; the host decides native render.
  render: Schema.optional(Schema.Literal("server")).annotate({
    description:
      "Open as a streamed tab even in the desktop app; use it for tools that answer browser_native_unsupported.",
  }),
}).check(
  Schema.makeFilter(
    (input) =>
      !(input.tabId !== undefined && input.reuse === false) ||
      "tabId cannot be combined with reuse=false.",
  ),
)
  .check(
    Schema.makeFilter(
      (input) => !(input.url !== undefined && input.target !== undefined) || "Give url or target, not both.",
    ),
  )
export type BrowserAutomationOpenInput = typeof BrowserAutomationOpenInput.Type

export const BrowserAutomationCloseInput = Schema.Struct(BrowserAutomationTabTargetFields)
export type BrowserAutomationCloseInput = typeof BrowserAutomationCloseInput.Type

export const BrowserAutomationReleaseInput = Schema.Struct(BrowserAutomationTabTargetFields)
export type BrowserAutomationReleaseInput = typeof BrowserAutomationReleaseInput.Type

export const BrowserAutomationNavigateAction = Schema.Literals(["goto", "back", "forward", "reload"])
export type BrowserAutomationNavigateAction = typeof BrowserAutomationNavigateAction.Type

export const BrowserAutomationReadiness = Schema.Literals(["load", "domContentLoaded", "none"])
export type BrowserAutomationReadiness = typeof BrowserAutomationReadiness.Type

export const BrowserAutomationNavigateInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  action: Schema.optional(BrowserAutomationNavigateAction).annotate({
    description: "Default 'goto'.",
  }),
  url: Schema.optional(BoundedUrl).annotate({
    description: `Website URL for 'goto'. ${URL_GUIDANCE}`,
  }),
  readiness: Schema.optional(BrowserAutomationReadiness).annotate({
    description: "Default 'load'. 'none': return at once.",
  }),
  timeoutMs: OptionalTimeoutMs,
  expectUrl: OptionalExpectUrl,
}).check(
  Schema.makeFilter((input) => {
    const action = input.action ?? "goto"
    if (action === "goto") return input.url !== undefined || "goto needs a url."
    return input.url === undefined || `${action} does not take a url.`
  }),
)
export type BrowserAutomationNavigateInput = typeof BrowserAutomationNavigateInput.Type

// ── Resize and appearance ─────────────────────────────────────────────────

const ResizeDimension = Schema.Int.check(
  Schema.isBetween({
    minimum: BROWSER_VIEWPORT_MIN_DIMENSION,
    maximum: BROWSER_VIEWPORT_MAX_DIMENSION,
  }),
)

export const BrowserAutomationResizeInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  mode: Schema.Literals(["fill", "freeform", "preset"]),
  preset: Schema.optional(BrowserViewportPresetId),
  width: Schema.optional(ResizeDimension),
  height: Schema.optional(ResizeDimension),
  orientation: Schema.optional(BrowserViewportOrientation),
  timeoutMs: OptionalTimeoutMs,
}).check(
  Schema.makeFilter((input) => {
    const hasPreset = input.preset !== undefined
    const hasWidth = input.width !== undefined
    const hasHeight = input.height !== undefined
    if (hasWidth !== hasHeight) return "Custom dimensions require both width and height."
    if (input.mode === "fill") {
      return !hasPreset && !hasWidth && input.orientation === undefined
        ? true
        : "Fill mode does not accept a preset, dimensions, or orientation."
    }
    if (input.mode === "freeform") {
      if (!hasWidth || !hasHeight || hasPreset || input.orientation !== undefined) {
        return "Freeform mode requires width and height and does not accept a preset or orientation."
      }
    } else if (!hasPreset || hasWidth || hasHeight) {
      return "Preset mode requires a preset and does not accept custom dimensions."
    }
    if (hasWidth && hasHeight && input.width! * input.height! > BROWSER_VIEWPORT_MAX_AREA) {
      return `Custom viewport area must not exceed ${BROWSER_VIEWPORT_MAX_AREA} pixels.`
    }
    return true
  }),
)
export type BrowserAutomationResizeInput = typeof BrowserAutomationResizeInput.Type

export const BrowserAutomationResizeResult = Schema.Struct({
  tabId: BrowserTabId,
  setting: BrowserViewportSetting,
  viewport: Schema.optional(BrowserRenderedViewportSize).annotate({
    description: "Viewport size after the resize. Omitted when it could not be measured.",
  }),
})
export type BrowserAutomationResizeResult = typeof BrowserAutomationResizeResult.Type

export const BrowserAutomationColorScheme = Schema.Literals(["system", "light", "dark"])
export type BrowserAutomationColorScheme = typeof BrowserAutomationColorScheme.Type

export const BrowserAutomationSetColorSchemeInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  colorScheme: BrowserAutomationColorScheme,
})
export type BrowserAutomationSetColorSchemeInput = typeof BrowserAutomationSetColorSchemeInput.Type

export const BrowserAutomationSetColorSchemeResult = Schema.Struct({
  tabId: BrowserTabId,
  colorScheme: BrowserAutomationColorScheme,
})
export type BrowserAutomationSetColorSchemeResult =
  typeof BrowserAutomationSetColorSchemeResult.Type

// ── Element targets ───────────────────────────────────────────────────────

export const BROWSER_AUTOMATION_FIND_BY = [
  "role",
  "text",
  "label",
  "placeholder",
  "alt",
  "title",
  "testid",
] as const
export const BrowserAutomationFindBy = Schema.Literals(BROWSER_AUTOMATION_FIND_BY)
export type BrowserAutomationFindBy = typeof BrowserAutomationFindBy.Type

/** A snapshot ref (`aria-ref=<generation>-<native>`); dies on navigation, a dialog, a new snapshot or a handoff. */
export const BrowserAutomationRefTarget = Schema.Struct({ ref: TrimmedNonEmptyString })
/** A CSS selector, or an XPath written `xpath=//…`. */
export const BrowserAutomationSelectorTarget = Schema.Struct({ selector: TrimmedNonEmptyString })
/** A semantic locator: `role` takes `name` and `exact`; the others match their attribute or text. */
export const BrowserAutomationFindTarget = Schema.Struct({
  find: Schema.Struct({
    by: BrowserAutomationFindBy,
    value: TrimmedNonEmptyString,
    name: Schema.optional(Schema.String),
    exact: Schema.optional(Schema.Boolean),
  }),
})
/** A point in page CSS pixels. */
export const BrowserAutomationPointTarget = Schema.Struct({ x: Schema.Finite, y: Schema.Finite })
export type BrowserAutomationPointTarget = typeof BrowserAutomationPointTarget.Type

export const BrowserAutomationTarget = Schema.Union([
  BrowserAutomationRefTarget,
  BrowserAutomationSelectorTarget,
  BrowserAutomationFindTarget,
  BrowserAutomationPointTarget,
])
export type BrowserAutomationTarget = typeof BrowserAutomationTarget.Type

/** An element target: every variant except a point. */
export const BrowserAutomationElementTarget = Schema.Union([
  BrowserAutomationRefTarget,
  BrowserAutomationSelectorTarget,
  BrowserAutomationFindTarget,
])
export type BrowserAutomationElementTarget = typeof BrowserAutomationElementTarget.Type

// ── Actions ───────────────────────────────────────────────────────────────

export const BROWSER_AUTOMATION_ACTIONS = [
  "click",
  "dblclick",
  "type",
  "fill",
  "insertText",
  "clear",
  "selectAll",
  "hover",
  "focus",
  "check",
  "uncheck",
  "select",
  "drag",
  "upload",
  "press",
  "scroll",
  "scrollIntoView",
  "highlight",
  "mouseMove",
  "mouseDown",
  "mouseUp",
  "wheel",
] as const
export const BrowserAutomationAction = Schema.Literals(BROWSER_AUTOMATION_ACTIONS)
export type BrowserAutomationAction = typeof BrowserAutomationAction.Type

const MouseButton = Schema.Literals(["left", "right", "middle"])
const KeyModifiers = Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"]))
const UploadPaths = Schema.Array(Schema.String.check(Schema.isNonEmpty())).check(
  Schema.isMaxLength(BROWSER_AUTOMATION_MAX_UPLOAD_PATHS),
)

const StepFields = {
  ...BrowserAutomationTabTargetFields,
  timeoutMs: OptionalTimeoutMs,
  expectUrl: OptionalExpectUrl,
}
const TargetedFields = { ...StepFields, target: BrowserAutomationTarget }
const ElementFields = { ...StepFields, target: BrowserAutomationElementTarget }
const OptionalElementFields = { ...StepFields, target: Schema.optional(BrowserAutomationElementTarget) }
const PointFields = { ...StepFields, target: BrowserAutomationPointTarget }

const hasDelta = Schema.makeFilter(
  (input: { readonly deltaX?: number | undefined; readonly deltaY?: number | undefined }) =>
    input.deltaX !== undefined || input.deltaY !== undefined || "Provide deltaX or deltaY.",
)

export const BrowserAutomationClickInput = Schema.Struct({
  ...TargetedFields,
  button: Schema.optional(MouseButton.annotate({ description: "Button. Default left. Right opens the menu." })),
  clickCount: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })).annotate({
      description: "1 click, 2 double, 3 triple. Default 1.",
    }),
  ),
})
export const BrowserAutomationDblclickInput = Schema.Struct({
  ...TargetedFields,
  button: Schema.optional(MouseButton),
})
export const BrowserAutomationHoverInput = Schema.Struct(TargetedFields)
export const BrowserAutomationTypeInput = Schema.Struct({
  ...OptionalElementFields,
  text: Schema.String,
  clear: Schema.optional(Schema.Boolean.annotate({ description: "Clear the input first. Default false." })),
})
export const BrowserAutomationFillInput = Schema.Struct({ ...ElementFields, value: Schema.String })
export const BrowserAutomationInsertTextInput = Schema.Struct({
  ...OptionalElementFields,
  text: Schema.String,
})
export const BrowserAutomationElementOnlyInput = Schema.Struct(ElementFields)
export const BrowserAutomationSelectAllInput = Schema.Struct(OptionalElementFields)
export const BrowserAutomationSelectInput = Schema.Struct({
  ...ElementFields,
  values: Schema.Array(Schema.String).check(Schema.isMaxLength(100)).annotate({
    description: "Empty clears it.",
  }),
})
export const BrowserAutomationDragInput = Schema.Struct({
  ...StepFields,
  source: BrowserAutomationTarget,
  target: BrowserAutomationTarget,
})
export const BrowserAutomationUploadInput = Schema.Struct({
  ...OptionalElementFields,
  paths: UploadPaths.annotate({
    description: "Files to set. Without a target they answer the open file picker; [] cancels it.",
  }),
})
export const BrowserAutomationPressInput = Schema.Struct({
  ...StepFields,
  key: Schema.Union([Schema.Literal(" "), TrimmedNonEmptyString]),
  modifiers: Schema.optional(KeyModifiers),
})
export const BrowserAutomationScrollInput = Schema.Struct({
  ...OptionalElementFields,
  deltaX: Schema.optional(Schema.Finite),
  deltaY: Schema.optional(Schema.Finite),
}).check(hasDelta)
export const BrowserAutomationHighlightInput = Schema.Struct(ElementFields)
export const BrowserAutomationMouseMoveInput = Schema.Struct(PointFields)
export const BrowserAutomationMouseButtonInput = Schema.Struct({
  ...PointFields,
  button: Schema.optional(MouseButton),
})
export const BrowserAutomationWheelInput = Schema.Struct({
  ...PointFields,
  deltaX: Schema.optional(Schema.Finite),
  deltaY: Schema.optional(Schema.Finite),
}).check(hasDelta)

/** Strict input for each `browser_act` action. The route decodes the flat input, then this one. */
export const BrowserAutomationActInputs = {
  click: BrowserAutomationClickInput,
  dblclick: BrowserAutomationDblclickInput,
  type: BrowserAutomationTypeInput,
  fill: BrowserAutomationFillInput,
  insertText: BrowserAutomationInsertTextInput,
  clear: BrowserAutomationElementOnlyInput,
  selectAll: BrowserAutomationSelectAllInput,
  hover: BrowserAutomationHoverInput,
  focus: BrowserAutomationElementOnlyInput,
  check: BrowserAutomationElementOnlyInput,
  uncheck: BrowserAutomationElementOnlyInput,
  select: BrowserAutomationSelectInput,
  drag: BrowserAutomationDragInput,
  upload: BrowserAutomationUploadInput,
  press: BrowserAutomationPressInput,
  scroll: BrowserAutomationScrollInput,
  scrollIntoView: BrowserAutomationElementOnlyInput,
  highlight: BrowserAutomationHighlightInput,
  mouseMove: BrowserAutomationMouseMoveInput,
  mouseDown: BrowserAutomationMouseButtonInput,
  mouseUp: BrowserAutomationMouseButtonInput,
  wheel: BrowserAutomationWheelInput,
} as const satisfies Record<BrowserAutomationAction, Schema.Top>

/** One flat shape for every page action. The server decodes it with the action's strict input. */
export const BrowserAutomationActInput = Schema.Struct({
  action: BrowserAutomationAction,
  ...StepFields,
  target: Schema.optional(BrowserAutomationTarget),
  source: Schema.optional(BrowserAutomationTarget),
  button: Schema.optional(MouseButton),
  clickCount: Schema.optional(Schema.Int),
  text: Schema.optional(Schema.String),
  value: Schema.optional(Schema.String),
  clear: Schema.optional(Schema.Boolean),
  values: Schema.optional(Schema.Array(Schema.String)),
  paths: Schema.optional(Schema.Array(Schema.String)),
  key: Schema.optional(Schema.String),
  modifiers: Schema.optional(KeyModifiers),
  deltaX: Schema.optional(Schema.Finite),
  deltaY: Schema.optional(Schema.Finite),
})
export type BrowserAutomationActInput = typeof BrowserAutomationActInput.Type

// ── Effects (Orca `runWithActionEffects`, PRD §5.6) ───────────────────────

export const BrowserAutomationEffects = Schema.Struct({
  url: Schema.optional(Schema.Struct({ from: Schema.String, to: Schema.String })),
  title: Schema.optional(Schema.Struct({ from: Schema.String, to: Schema.String })),
  newTabs: Schema.Array(Schema.Struct({ tabId: Schema.optional(BrowserTabId), url: Schema.String })),
  blockedPopups: Schema.Int,
  downloads: Schema.Int,
  consoleErrors: Schema.Array(Schema.String),
  dialog: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
  fileChooser: Schema.NullOr(BrowserAutomationFileChooserState),
  /** Omitted while the page is still loading or could not be read; take a snapshot then. */
  page: Schema.optional(
    Schema.Union([
      Schema.Literal("unchanged"),
      Schema.Struct({ added: Schema.Array(Schema.String), removed: Schema.Array(Schema.String) }),
    ]),
  ),
  loading: Schema.Boolean,
  settled: Schema.Boolean,
  /** `window.print()` calls refused during the action on an agent-led tab (PRD D-12). */
  blockedPrints: Schema.optional(Schema.Int),
  /** A passkey request the page is waiting on after the action (PAN-6046). */
  passkeyRequest: Schema.optional(Schema.NullOr(BrowserAutomationPasskeyRequest)),
})
export type BrowserAutomationEffects = typeof BrowserAutomationEffects.Type

export const BrowserAutomationActResult = Schema.Struct({
  result: Schema.optional(Schema.Unknown),
  effects: BrowserAutomationEffects,
})
export type BrowserAutomationActResult = typeof BrowserAutomationActResult.Type

// ── Query, evaluate, wait ─────────────────────────────────────────────────

export const BROWSER_AUTOMATION_QUERY_WHAT = [
  "text",
  "html",
  "value",
  "url",
  "title",
  "count",
  "box",
  "visible",
  "enabled",
  "checked",
] as const
export const BrowserAutomationQueryWhat = Schema.Literals(BROWSER_AUTOMATION_QUERY_WHAT)
export type BrowserAutomationQueryWhat = typeof BrowserAutomationQueryWhat.Type

export const BrowserAutomationQuery = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  what: BrowserAutomationQueryWhat,
  target: Schema.optional(BrowserAutomationElementTarget),
}).check(
  Schema.makeFilter((input) => {
    const pageWide = input.what === "url" || input.what === "title"
    if (pageWide) return input.target === undefined || `${input.what} does not take a target.`
    return input.target !== undefined || `${input.what} needs a target.`
  }),
)
export type BrowserAutomationQuery = typeof BrowserAutomationQuery.Type

/** Page data handed to an agent is always marked untrusted (PRD D-13). */
export const BrowserAutomationUntrustedValue = Schema.Struct({
  value: Schema.Unknown,
  untrusted: Schema.Literal(true),
})
export type BrowserAutomationUntrustedValue = typeof BrowserAutomationUntrustedValue.Type

export const BrowserAutomationEvaluateInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  expression: TrimmedNonEmptyString.check(Schema.isMaxLength(BROWSER_AUTOMATION_MAX_EVALUATION_BYTES)),
  awaitPromise: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
})
export type BrowserAutomationEvaluateInput = typeof BrowserAutomationEvaluateInput.Type

export const BrowserAutomationWaitForInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  target: Schema.optional(BrowserAutomationElementTarget),
  state: Schema.optional(Schema.Literals(["visible", "hidden"])).annotate({
    description: "Wait for the target to be visible or hidden. Default visible.",
  }),
  text: Schema.optional(NonBlankString).annotate({ description: "Case counts." }),
  url: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "A glob with * matches the whole URL; anything else matches a substring.",
  }),
  load: Schema.optional(Schema.Literals(["load", "domcontentloaded", "networkidle"])),
  fn: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(BROWSER_AUTOMATION_MAX_EVALUATION_BYTES)),
  ).annotate({ description: "A JavaScript expression to wait on until it is truthy." }),
  timeoutMs: OptionalTimeoutMs,
}).check(
  Schema.makeFilter((input) => {
    if (input.state !== undefined && input.target === undefined) return "state needs a target."
    return (
      input.target !== undefined ||
      input.text !== undefined ||
      input.url !== undefined ||
      input.load !== undefined ||
      input.fn !== undefined ||
      "Provide at least one wait condition."
    )
  }),
)
export type BrowserAutomationWaitForInput = typeof BrowserAutomationWaitForInput.Type

// ── Diagnostics and snapshot ──────────────────────────────────────────────

export const BrowserAutomationConsoleEntry = Schema.Struct({
  level: Schema.String,
  text: Schema.String,
  timestamp: Schema.String,
  source: Schema.optional(Schema.String),
})
export type BrowserAutomationConsoleEntry = typeof BrowserAutomationConsoleEntry.Type

export const BrowserAutomationNetworkEntry = Schema.Struct({
  url: Schema.String,
  method: Schema.String,
  status: Schema.NullOr(Schema.Number),
  failed: Schema.Boolean,
  errorText: Schema.optional(Schema.String),
  timestamp: Schema.String,
  /** Playwright's resource type (`document`, `xhr`, `fetch`, `script`, …) when known. */
  resourceType: Schema.optional(Schema.String),
})
export type BrowserAutomationNetworkEntry = typeof BrowserAutomationNetworkEntry.Type

export const BrowserAutomationActionEvent = Schema.Struct({
  id: Schema.String,
  action: Schema.String,
  status: Schema.Literals(["running", "succeeded", "failed", "interrupted"]),
  startedAt: Schema.String,
  completedAt: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
})
export type BrowserAutomationActionEvent = typeof BrowserAutomationActionEvent.Type

/** Orca snapshot flags applied to the tree after masking (PRD §5.5). */
export const BrowserAutomationSnapshotFlags = Schema.Struct({
  interactive: Schema.optional(Schema.Boolean.annotate({ description: "Keep only interactive elements." })),
  compact: Schema.optional(Schema.Boolean.annotate({ description: "Drop unnamed structural lines." })),
  depth: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  selector: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Snapshot only the subtree of this CSS or xpath=… selector.",
  }),
  urls: Schema.optional(Schema.Boolean.annotate({ description: "Keep link URLs. Default false." })),
  delta: Schema.optional(
    Schema.Boolean.annotate({ description: "Answer only the lines added and removed since your last delta." }),
  ),
  includeImage: Schema.optional(Schema.Boolean.annotate({ description: "Return a screenshot. Default false." })),
  save: Schema.optional(Schema.Boolean.annotate({ description: "Save the screenshot and return its path." })),
})
export type BrowserAutomationSnapshotFlags = typeof BrowserAutomationSnapshotFlags.Type

export const BrowserAutomationSnapshotInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  ...BrowserAutomationSnapshotFlags.fields,
})
export type BrowserAutomationSnapshotInput = typeof BrowserAutomationSnapshotInput.Type

export const BrowserAutomationScreenshotImage = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
})
export type BrowserAutomationScreenshotImage = typeof BrowserAutomationScreenshotImage.Type

export const BrowserAutomationSnapshotDelta = Schema.Struct({
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
})
export type BrowserAutomationSnapshotDelta = typeof BrowserAutomationSnapshotDelta.Type

export const BrowserAutomationSnapshot = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  loading: Schema.Boolean,
  loadError: Schema.optional(BrowserAutomationLoadError),
  visibleText: Schema.String,
  accessibilityTree: Schema.Unknown,
  /** Set instead of a full tree when the request asked for `delta` and a baseline existed. */
  delta: Schema.optional(BrowserAutomationSnapshotDelta),
  consoleEntries: Schema.Array(BrowserAutomationConsoleEntry),
  networkEntries: Schema.Array(BrowserAutomationNetworkEntry),
  actionTimeline: Schema.Array(BrowserAutomationActionEvent),
  screenshot: Schema.optional(BrowserAutomationScreenshotImage),
  screenshotPath: Schema.optional(Schema.String),
  untrusted: Schema.Literal(true),
})
export type BrowserAutomationSnapshot = typeof BrowserAutomationSnapshot.Type

export const BrowserAutomationSnapshotMetadata = Schema.Struct({
  ...BrowserAutomationSnapshot.fields,
  screenshot: Schema.optional(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
})
export type BrowserAutomationSnapshotMetadata = typeof BrowserAutomationSnapshotMetadata.Type

export const BrowserAutomationScreenshotInput = Schema.Struct({
  ...BrowserAutomationTabTargetFields,
  format: Schema.optional(Schema.Literals(["png", "jpeg"])),
  annotate: Schema.optional(
    Schema.Boolean.annotate({ description: "Draw each snapshot ref's label at its element." }),
  ),
  ifChanged: Schema.optional(
    Schema.Boolean.annotate({ description: "Answer { unchanged: true } when the page looks the same as last time." }),
  ),
  save: Schema.optional(Schema.Boolean.annotate({ description: "Save the image and return its path." })),
  fullPage: Schema.optional(
    Schema.Boolean.annotate({
      description: "Capture the whole page, not only the viewport. Not with annotate or ifChanged.",
    }),
  ),
})
export type BrowserAutomationScreenshotInput = typeof BrowserAutomationScreenshotInput.Type

export const BrowserAutomationScreenshotResult = Schema.Struct({
  mimeType: Schema.Literals(["image/png", "image/jpeg"]),
  data: Schema.optional(Schema.String),
  width: Schema.Int,
  height: Schema.Int,
  unchanged: Schema.optional(Schema.Boolean),
  screenshotPath: Schema.optional(Schema.String),
  fullPage: Schema.optional(Schema.Boolean),
})
export type BrowserAutomationScreenshotResult = typeof BrowserAutomationScreenshotResult.Type

// ── Agent access settings (ORCA-56, T3-36, T3-47) ─────────────────────────

/** Which private addresses agents may load: `loopback` keeps dev servers on this machine reachable. */
export const BrowserAgentPrivateNetwork = Schema.Literals(["loopback", "all", "none"])
export type BrowserAgentPrivateNetwork = typeof BrowserAgentPrivateNetwork.Type

export const BrowserAgentAccessPolicy = Schema.Struct({
  organization: Schema.String,
  supportUrl: Schema.NullOr(Schema.String),
  /** The managed policy's locked `browser.agentAccess` value, or null when it does not lock it. */
  lockedAgentAccess: Schema.NullOr(Schema.Boolean),
  /** Why the policy file is unusable; agent access is refused while this is set. */
  invalid: Schema.NullOr(Schema.String),
})
export type BrowserAgentAccessPolicy = typeof BrowserAgentAccessPolicy.Type

export const BrowserAgentAccessSettings = Schema.Struct({
  enabled: Schema.Boolean,
  projects: Schema.Record(Schema.String, Schema.Boolean),
  privateNetwork: BrowserAgentPrivateNetwork,
  policy: Schema.NullOr(BrowserAgentAccessPolicy),
})
export type BrowserAgentAccessSettings = typeof BrowserAgentAccessSettings.Type

/** `PUT /api/browser/agent-access` body: any subset of the settings. A project set to null loses its override. */
export const BrowserAgentAccessUpdate = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  projects: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(Schema.Boolean))),
  privateNetwork: Schema.optional(BrowserAgentPrivateNetwork),
})
export type BrowserAgentAccessUpdate = typeof BrowserAgentAccessUpdate.Type

// ── Error codes (PRD D-24) ────────────────────────────────────────────────

/** Every agent browser error code and its HTTP status. The JSON `error` field carries the code. */
export const BROWSER_AGENT_ERROR_STATUS = {
  browser_agent_only: 403,
  browser_no_scope: 403,
  browser_use_disabled: 403,
  browser_policy_invalid: 403,
  tab_not_found: 404,
  browser_no_tab: 404,
  browser_tab_required: 409,
  browser_tab_limit: 409,
  tab_limit_reached: 409,
  browser_human_control: 409,
  /** PAN-7797: a person signs in on this tab, or on the tab that opened it, for an agent. */
  browser_sign_in_pending: 409,
  browser_agent_mismatch: 409,
  browser_vendor_owned: 409,
  browser_dialog_pending: 409,
  browser_interrupted: 409,
  browser_stale_ref: 409,
  browser_element_not_interactable: 409,
  browser_expected_url_mismatch: 409,
  browser_url_blocked: 400,
  browser_upload_path_denied: 403,
  browser_evaluate_profile_denied: 403,
  browser_profile_unattended: 403,
  browser_policy_locked: 409,
  browser_timeout: 408,
  browser_result_too_large: 413,
  browser_unavailable: 503,
  bad_request: 400,
  // PAN-6043 (P7, PRD D-21)
  browser_profile_data_denied: 403,
  browser_write_path_denied: 403,
  browser_secret_path_denied: 403,
  browser_capture_active: 409,
  browser_capture_not_active: 409,
  browser_recording_active: 409,
  browser_recording_not_active: 409,
  browser_intercept_limit: 409,
  // PAN-6048 (P12, D-11)
  extension_page: 403,
  extension_not_found: 404,
  // PAN-6050 (P14 D-8): the feature needs a streamed tab.
  browser_native_unsupported: 409,
} as const

export type BrowserAgentErrorCode = keyof typeof BROWSER_AGENT_ERROR_STATUS
export const BROWSER_AGENT_ERROR_CODES = Object.keys(
  BROWSER_AGENT_ERROR_STATUS,
) as ReadonlyArray<BrowserAgentErrorCode>
export const BrowserAgentErrorCode = Schema.Literals(
  BROWSER_AGENT_ERROR_CODES as unknown as readonly [BrowserAgentErrorCode, ...BrowserAgentErrorCode[]],
)
