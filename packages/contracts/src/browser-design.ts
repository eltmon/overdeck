// PAN-6040 (browser epic PAN-6035, pillar P4): Design Mode wire and note
// contract. The `design*` inputs join `BrowserStreamInput` and the four
// outputs join `BrowserViewerOutput` (browser-stream.ts), so the
// `/ws/browser` server decodes them like every other viewer message and drops
// what fails. The note shapes are the REST JSON of
// `/api/browser/tabs/:tabId/notes`. `BrowserGrabTarget` mirrors Orca's
// `src/shared/browser/element-grab/browser-grab-types.ts` field for field;
// `BrowserStackFrame` and the element-context additions mirror t3code's
// `PickedElementPayload`. Rects are page CSS px relative to the viewport,
// like the `selectMenu` geometry.
import { Schema } from "effect"
import { BrowserTabId } from "./browser"

// ── Constants ─────────────────────────────────────────────────────────────

export const BROWSER_DESIGN_LIMITS = {
  commentMaxLength: 2000,
  notesMaxPerPage: 20,
  maxSelectedElements: 32,
  maxRegionElements: 20,
  maxRegions: 20,
  maxStyleChanges: 64,
  maxNoteImages: 8,
  noteImageMaxBytes: 10 * 1024 * 1024,
  screenshotMaxBytes: 2 * 1024 * 1024,
  markupMaxBytes: 8 * 1024 * 1024,
  labelMaxLength: 80,
  grabTextMaxLength: 64 * 1024,
  maxAnchors: 200,
} as const

/** Most characters of one style value (`designStyle.value`, change records). */
const STYLE_VALUE_MAX_LENGTH = 200
/** Most characters of an overlay element or region id (`<prefix>_<nonce>_<seq>`). */
const DESIGN_ID_MAX_LENGTH = 128
const NEARBY_TEXT_MAX = 10
const ANCESTOR_PATH_MAX = 10
const STACK_MAX = 20

const maxString = (n: number) => Schema.String.check(Schema.isMaxLength(n))
const DesignId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(DESIGN_ID_MAX_LENGTH),
)
const Label = maxString(BROWSER_DESIGN_LIMITS.labelMaxLength)
const StyleValue = maxString(STYLE_VALUE_MAX_LENGTH)
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const maxItems = <S extends Schema.Top>(item: S, n: number) =>
  Schema.Array(item).check(Schema.isMaxLength(n))

// ── Shared vocabulary ─────────────────────────────────────────────────────

export const BrowserDesignTool = Schema.Literals(["select", "grab", "region", "erase", "draw"])
export type BrowserDesignTool = typeof BrowserDesignTool.Type

export const BrowserDesignNavDirection = Schema.Literals(["parent", "child", "previous", "next"])
export type BrowserDesignNavDirection = typeof BrowserDesignNavDirection.Type

/** The CSS properties the Style panel can change (t3code style tweaks). */
export const BrowserDesignStyleProperty = Schema.Literals([
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "color",
  "background-color",
  "opacity",
  "border-radius",
  "border-color",
  "border-width",
  "width",
  "height",
  "padding",
  "margin",
  "gap",
])
export type BrowserDesignStyleProperty = typeof BrowserDesignStyleProperty.Type

export const BrowserDesignRect = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
})
export type BrowserDesignRect = typeof BrowserDesignRect.Type

/** The dashboard theme values the overlay paints with (`--ring`, `--primary-foreground`, `--font-mono`). */
export const BrowserDesignTheme = Schema.Struct({
  ring: maxString(64),
  ringForeground: maxString(64),
  labelFont: maxString(200),
})
export type BrowserDesignTheme = typeof BrowserDesignTheme.Type

/** One element the overlay outlines: its id, `tag#id.class` label and viewport rect. */
export const BrowserDesignTarget = Schema.Struct({
  id: DesignId,
  label: Label,
  rect: BrowserDesignRect,
})
export type BrowserDesignTarget = typeof BrowserDesignTarget.Type

export const BrowserDesignUnsupportedReason = Schema.Literals([
  "no-control",
  "not-live",
  "blank",
  "pdf",
  "error-page",
  "injection-failed",
])
export type BrowserDesignUnsupportedReason = typeof BrowserDesignUnsupportedReason.Type

export const BrowserDesignEndReason = Schema.Literals([
  "stopped",
  "released",
  "control-lost-viewer",
  "control-lost-agent",
  "disconnected",
  "page-replaced",
])
export type BrowserDesignEndReason = typeof BrowserDesignEndReason.Type

// ── Viewer input ──────────────────────────────────────────────────────────

/** Starts (or resumes) Design Mode; the server answers `designState`. */
export const BrowserDesignStartInput = Schema.Struct({
  type: Schema.Literal("designStart"),
  tool: BrowserDesignTool,
  theme: BrowserDesignTheme,
})

/** Ends Design Mode (`ended.reason: 'stopped'`). */
export const BrowserDesignStopInput = Schema.Struct({ type: Schema.Literal("designStop") })

/** Switches the tool; `draw` makes the overlay passive. */
export const BrowserDesignToolInput = Schema.Struct({
  type: Schema.Literal("designTool"),
  tool: BrowserDesignTool,
})

export const BrowserDesignThemeInput = Schema.Struct({
  type: Schema.Literal("designTheme"),
  theme: BrowserDesignTheme,
})

/** Moves the hovered or held element by DOM navigation. */
export const BrowserDesignNavInput = Schema.Struct({
  type: Schema.Literal("designNav"),
  direction: BrowserDesignNavDirection,
})

/** Clears the selection and regions and restores changed styles. */
export const BrowserDesignClearInput = Schema.Struct({ type: Schema.Literal("designClear") })

/** Removes one element or region from the selection. */
export const BrowserDesignDeselectInput = Schema.Struct({
  type: Schema.Literal("designDeselect"),
  id: DesignId,
})

/** Applies one property to every selected element; `null` resets it. */
export const BrowserDesignStyleInput = Schema.Struct({
  type: Schema.Literal("designStyle"),
  property: BrowserDesignStyleProperty,
  value: Schema.NullOr(StyleValue),
})

/** Restores every changed property. */
export const BrowserDesignStyleResetInput = Schema.Struct({
  type: Schema.Literal("designStyleReset"),
})

/** Copies these elements' context; the server answers `designGrab`. */
export const BrowserDesignGrabInput = Schema.Struct({
  type: Schema.Literal("designGrab"),
  ids: Schema.Array(DesignId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BROWSER_DESIGN_LIMITS.maxSelectedElements),
  ),
})

/** The Design Mode members of `BrowserStreamInput`. */
export const BROWSER_DESIGN_STREAM_INPUTS = [
  BrowserDesignStartInput,
  BrowserDesignStopInput,
  BrowserDesignToolInput,
  BrowserDesignThemeInput,
  BrowserDesignNavInput,
  BrowserDesignClearInput,
  BrowserDesignDeselectInput,
  BrowserDesignStyleInput,
  BrowserDesignStyleResetInput,
  BrowserDesignGrabInput,
] as const

// ── Viewer output (controller only) ───────────────────────────────────────

export const BrowserDesignRegion = Schema.Struct({ id: DesignId, rect: BrowserDesignRect })
export type BrowserDesignRegion = typeof BrowserDesignRegion.Type

/** A note's pin position; `rect` is null when its element is gone. */
export const BrowserDesignAnchor = Schema.Struct({
  noteId: Schema.String,
  rect: Schema.NullOr(BrowserDesignRect),
})
export type BrowserDesignAnchor = typeof BrowserDesignAnchor.Type

export const BrowserDesignStyleChange = Schema.Struct({
  property: BrowserDesignStyleProperty,
  previousValue: StyleValue,
  value: StyleValue,
})
export type BrowserDesignStyleChange = typeof BrowserDesignStyleChange.Type

/** The first selected element's computed value of every Style panel property. */
export const BrowserDesignStyleSeed = Schema.Record(BrowserDesignStyleProperty, StyleValue)
export type BrowserDesignStyleSeed = typeof BrowserDesignStyleSeed.Type

export const BrowserDesignUnsupported = Schema.Struct({
  reason: BrowserDesignUnsupportedReason,
  message: Schema.String,
})
export type BrowserDesignUnsupported = typeof BrowserDesignUnsupported.Type

export const BrowserDesignEnded = Schema.Struct({
  reason: BrowserDesignEndReason,
  message: Schema.String,
})
export type BrowserDesignEnded = typeof BrowserDesignEnded.Type

export const BrowserDesignStateOutput = Schema.Struct({
  type: Schema.Literal("designState"),
  active: Schema.Boolean,
  tool: BrowserDesignTool,
  documentId: Schema.String,
  hover: Schema.NullOr(BrowserDesignTarget),
  selection: maxItems(BrowserDesignTarget, BROWSER_DESIGN_LIMITS.maxSelectedElements),
  /** The marquee being dragged. */
  region: Schema.NullOr(BrowserDesignRect),
  regions: maxItems(BrowserDesignRegion, BROWSER_DESIGN_LIMITS.maxRegions),
  held: Schema.NullOr(BrowserDesignTarget),
  anchors: maxItems(BrowserDesignAnchor, BROWSER_DESIGN_LIMITS.maxAnchors),
  styleChanges: maxItems(BrowserDesignStyleChange, BROWSER_DESIGN_LIMITS.maxStyleChanges),
  styleSeed: Schema.NullOr(BrowserDesignStyleSeed),
  unsupported: Schema.NullOr(BrowserDesignUnsupported),
  ended: Schema.NullOr(BrowserDesignEnded),
})
export type BrowserDesignStateOutput = typeof BrowserDesignStateOutput.Type

/**
 * The copied context text: `formatSingleGrabPayloadAsText` for one element,
 * `formatGrabPayloadsForClipboard` for several. `label` is the first element's.
 */
export const BrowserDesignGrabOutput = Schema.Struct({
  type: Schema.Literal("designGrab"),
  ids: Schema.Array(DesignId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BROWSER_DESIGN_LIMITS.maxSelectedElements),
  ),
  label: Label,
  text: maxString(BROWSER_DESIGN_LIMITS.grabTextMaxLength),
})
export type BrowserDesignGrabOutput = typeof BrowserDesignGrabOutput.Type

/** A Grab right-click at viewport point (`x`, `y`). */
export const BrowserDesignMenuOutput = Schema.Struct({
  type: Schema.Literal("designMenu"),
  id: DesignId,
  label: Label,
  x: Schema.Finite,
  y: Schema.Finite,
})
export type BrowserDesignMenuOutput = typeof BrowserDesignMenuOutput.Type

/** A Grab left click; the pane then sends `designGrab{ids:[id]}` itself, so copying stays one path. */
export const BrowserDesignPickedOutput = Schema.Struct({
  type: Schema.Literal("designPicked"),
  id: DesignId,
  label: Label,
})
export type BrowserDesignPickedOutput = typeof BrowserDesignPickedOutput.Type

/** The Design Mode members of `BrowserViewerOutput`. */
export const BROWSER_DESIGN_VIEWER_OUTPUTS = [
  BrowserDesignStateOutput,
  BrowserDesignGrabOutput,
  BrowserDesignMenuOutput,
  BrowserDesignPickedOutput,
] as const

// ── Notes (REST JSON) ─────────────────────────────────────────────────────

/** Page metadata captured with a note or grab (Orca `BrowserGrabPageContext`). */
export const BrowserGrabPage = Schema.Struct({
  sanitizedUrl: Schema.String,
  title: Schema.String,
  viewportWidth: Schema.Finite,
  viewportHeight: Schema.Finite,
  scrollX: Schema.Finite,
  scrollY: Schema.Finite,
  devicePixelRatio: Schema.Finite,
  capturedAt: Schema.String,
})
export type BrowserGrabPage = typeof BrowserGrabPage.Type

/** One React stack frame (t3code `PickedElementPayload`). */
export const BrowserStackFrame = Schema.Struct({
  functionName: Schema.NullOr(Schema.String),
  fileName: Schema.NullOr(Schema.String),
  lineNumber: Schema.NullOr(Schema.Finite),
  columnNumber: Schema.NullOr(Schema.Finite),
})
export type BrowserStackFrame = typeof BrowserStackFrame.Type

export const BrowserGrabAccessibility = Schema.Struct({
  role: Schema.NullOr(Schema.String),
  accessibleName: Schema.NullOr(Schema.String),
  ariaLabel: Schema.NullOr(Schema.String),
  ariaLabelledBy: Schema.NullOr(Schema.String),
})
export type BrowserGrabAccessibility = typeof BrowserGrabAccessibility.Type

export const BrowserGrabComputedStyles = Schema.Struct({
  display: Schema.String,
  position: Schema.String,
  width: Schema.String,
  height: Schema.String,
  margin: Schema.String,
  padding: Schema.String,
  color: Schema.String,
  backgroundColor: Schema.String,
  border: Schema.String,
  borderRadius: Schema.String,
  fontFamily: Schema.String,
  fontSize: Schema.String,
  fontWeight: Schema.String,
  lineHeight: Schema.String,
  textAlign: Schema.String,
  zIndex: Schema.String,
})
export type BrowserGrabComputedStyles = typeof BrowserGrabComputedStyles.Type

/** The isolated-world fields of one element (Orca `BrowserGrabTarget`). */
export const BrowserGrabTarget = Schema.Struct({
  tagName: Schema.String,
  selector: Schema.String,
  elementPath: Schema.optional(Schema.String),
  fullPath: Schema.optional(Schema.String),
  cssClasses: Schema.optional(Schema.String),
  nearbyElements: Schema.optional(Schema.Array(Schema.String)),
  selectedText: Schema.optional(Schema.NullOr(Schema.String)),
  isFixed: Schema.optional(Schema.Boolean),
  reactComponents: Schema.optional(Schema.NullOr(Schema.String)),
  sourceFile: Schema.optional(Schema.NullOr(Schema.String)),
  textSnippet: Schema.String,
  htmlSnippet: Schema.String,
  attributes: Schema.Record(Schema.String, Schema.String),
  accessibility: BrowserGrabAccessibility,
  rectViewport: BrowserDesignRect,
  rectPage: BrowserDesignRect,
  computedStyles: BrowserGrabComputedStyles,
})
export type BrowserGrabTarget = typeof BrowserGrabTarget.Type

/** `BrowserGrabTarget` plus nearby text, ancestors and the page-world React data. */
export const BrowserElementContext = Schema.Struct({
  ...BrowserGrabTarget.fields,
  nearbyText: maxItems(Schema.String, NEARBY_TEXT_MAX),
  ancestorPath: maxItems(Schema.String, ANCESTOR_PATH_MAX),
  componentName: Schema.NullOr(Schema.String),
  source: Schema.NullOr(BrowserStackFrame),
  stack: maxItems(BrowserStackFrame, STACK_MAX),
})
export type BrowserElementContext = typeof BrowserElementContext.Type

export const BrowserNoteIntent = Schema.Literals(["fix", "change", "question", "approve"])
export type BrowserNoteIntent = typeof BrowserNoteIntent.Type

export const BrowserNotePriority = Schema.Literals(["blocking", "important", "suggestion"])
export type BrowserNotePriority = typeof BrowserNotePriority.Type

export const BrowserNoteKind = Schema.Literals(["elements", "region", "markup"])
export type BrowserNoteKind = typeof BrowserNoteKind.Type

export const BrowserNoteElement = Schema.Struct({
  label: Label,
  context: BrowserElementContext,
})
export type BrowserNoteElement = typeof BrowserNoteElement.Type

/** A requested style change; `selector` is the element's selector when known. */
export const BrowserNoteStyleChange = Schema.Struct({
  selector: Schema.NullOr(Schema.String),
  property: BrowserDesignStyleProperty,
  previousValue: StyleValue,
  value: StyleValue,
})
export type BrowserNoteStyleChange = typeof BrowserNoteStyleChange.Type

export const BrowserNoteScreenshot = Schema.Struct({
  path: Schema.String,
  width: PositiveInt,
  height: PositiveInt,
  bytes: NonNegativeInt,
})
export type BrowserNoteScreenshot = typeof BrowserNoteScreenshot.Type

export const BrowserNoteImage = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
})
export type BrowserNoteImage = typeof BrowserNoteImage.Type

const Comment = maxString(BROWSER_DESIGN_LIMITS.commentMaxLength)

export const BrowserNote = Schema.Struct({
  id: Schema.String,
  tabId: BrowserTabId,
  kind: BrowserNoteKind,
  page: BrowserGrabPage,
  comment: Comment,
  intent: BrowserNoteIntent,
  priority: BrowserNotePriority,
  elements: maxItems(BrowserNoteElement, BROWSER_DESIGN_LIMITS.maxSelectedElements),
  regions: maxItems(BrowserDesignRect, BROWSER_DESIGN_LIMITS.maxRegions),
  styleChanges: maxItems(BrowserNoteStyleChange, BROWSER_DESIGN_LIMITS.maxStyleChanges),
  screenshot: Schema.NullOr(BrowserNoteScreenshot),
  screenshotFailed: Schema.Boolean,
  images: maxItems(BrowserNoteImage, BROWSER_DESIGN_LIMITS.maxNoteImages),
  createdAt: Schema.String,
})
export type BrowserNote = typeof BrowserNote.Type

/** The body of a note creation: overlay selection and region ids plus uploaded image ids. */
export const BrowserNoteCreate = Schema.Struct({
  comment: Comment,
  intent: BrowserNoteIntent,
  priority: BrowserNotePriority,
  selection: maxItems(DesignId, BROWSER_DESIGN_LIMITS.maxSelectedElements),
  regionIds: maxItems(DesignId, BROWSER_DESIGN_LIMITS.maxRegions),
  imageIds: maxItems(Schema.String, BROWSER_DESIGN_LIMITS.maxNoteImages),
})
export type BrowserNoteCreate = typeof BrowserNoteCreate.Type
