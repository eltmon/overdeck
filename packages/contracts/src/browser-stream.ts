// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/client-runtime/src/preview/serverBrowserStream.ts @ c60c07ab2a1
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
//
// PAN-6038 (browser epic PAN-6035, pillar P2): wire contract of the
// `/ws/browser` stream. Binary messages are frames (raw JPEG bytes, or a
// 0-byte latency probe); text messages are the JSON objects below, each with
// a `type` field. t3code types the viewer input as a plain TS union
// (`PreviewStreamInput`, serverBrowserStream.ts lines 60–109) and its output
// as `ServerBrowserViewerOutput` (ServerBrowser.ts lines 313–371); Overdeck
// makes both Effect Schemas because the socket is a network boundary: the
// server decodes every client message with
// `Schema.decodeUnknownOption(BrowserStreamInput)` and drops what fails.
// Adaptations: `Preview` renamed to `Browser`; `viewport{setting}` (P3),
// `probe` (P15), `clipboard` (P3) and `download` (P3/P7) are not part of P2;
// `pointer` arrived with P6 (PAN-6042). Overdeck additions: the `tab`, `stats`, `unavailable` and
// `externalApp(Closed)` outputs, the `externalApp` input, `back`/`forward`
// mouse buttons, the agent identity on `control` and the dialog `origin`.
import { Schema } from "effect"
import {
  BROWSER_URL_MAX_LENGTH,
  BrowserEngineFailureReason,
  BrowserTabId,
  BrowserTabSnapshot,
} from "./browser"

// ── Constants ─────────────────────────────────────────────────────────────

export const BROWSER_STREAM_PATH = "/ws/browser"

/** WebSocket close codes of `/ws/browser`. */
export const BROWSER_STREAM_CLOSE = {
  /** The tab does not exist or was closed. */
  tabGone: 4404,
  /** The engine cannot run; an `unavailable` message precedes the close. */
  unavailable: 4503,
  /** The page behind the tab was replaced; reconnect to the same tab. */
  reconnect: 1012,
  /** The viewer's credential was revoked. */
  revoked: 4401,
} as const

/** Most characters one `text` input may carry (IME commit or paste). */
export const BROWSER_STREAM_TEXT_LIMIT = 10_000
/** Most characters of a dialog message, default value or prompt answer. */
export const BROWSER_STREAM_DIALOG_TEXT_LIMIT = 4_000
/** Most options one `<select>` menu offers. */
export const BROWSER_SELECT_MENU_OPTION_LIMIT = 10_000
/** Most characters of one `<select>` option label. */
export const BROWSER_SELECT_MENU_LABEL_LIMIT = 150
/** Most characters of a file chooser `accept` list. */
export const BROWSER_FILE_CHOOSER_ACCEPT_LIMIT = 1_024
export const BROWSER_UPLOAD_MAX_FILE_BYTES = 100 * 1024 * 1024
export const BROWSER_UPLOAD_MAX_FILES = 20

/** Modifier bit flags of `mouse`, `wheel` and `key` inputs (CDP `Input` modifiers). */
export const browserStreamModifiers = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Modifiers = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 }))
const DialogText = Schema.String.check(Schema.isMaxLength(BROWSER_STREAM_DIALOG_TEXT_LIMIT))

// ── Viewer input ──────────────────────────────────────────────────────────

export const BrowserStreamMouseButton = Schema.Literals([
  "none",
  "left",
  "middle",
  "right",
  "back",
  "forward",
])
export type BrowserStreamMouseButton = typeof BrowserStreamMouseButton.Type

/** Releases the frame window; sent for every binary message. */
const AckInput = Schema.Struct({ type: Schema.Literal("ack") })
const TakeControlInput = Schema.Struct({ type: Schema.Literal("takeControl") })
const ReleaseControlInput = Schema.Struct({ type: Schema.Literal("releaseControl") })
const StopLoadingInput = Schema.Struct({ type: Schema.Literal("stopLoading") })

/** Answers the pending dialog; `auth` answers also carry the challenge id and credentials. */
const DialogInput = Schema.Struct({
  type: Schema.Literal("dialog"),
  accept: Schema.Boolean,
  promptText: Schema.optional(DialogText),
  authChallengeId: Schema.optional(Schema.String),
  username: Schema.optional(Schema.String),
  password: Schema.optional(Schema.String),
})

/** Coordinates are page CSS px. */
const MouseInput = Schema.Struct({
  type: Schema.Literal("mouse"),
  action: Schema.Literals(["move", "down", "up"]),
  x: Schema.Finite,
  y: Schema.Finite,
  button: BrowserStreamMouseButton,
  /** Pressed buttons: left 1, right 2, middle 4, back 8, forward 16. */
  buttons: NonNegativeInt,
  clickCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  modifiers: Modifiers,
})

const WheelInput = Schema.Struct({
  type: Schema.Literal("wheel"),
  x: Schema.Finite,
  y: Schema.Finite,
  deltaX: Schema.Finite,
  deltaY: Schema.Finite,
  modifiers: Modifiers,
})

const KeyInput = Schema.Struct({
  type: Schema.Literal("key"),
  action: Schema.Literals(["down", "up"]),
  key: Schema.String,
  code: Schema.String,
  /** Windows virtual key code (DOM `keyCode`); Enter, Backspace and arrows need it. */
  keyCode: Schema.optional(NonNegativeInt),
  /** Only for printable keys without Ctrl or Meta. */
  text: Schema.optional(Schema.String),
  modifiers: Modifiers,
})

/** Inserted text: an IME commit or a paste. */
const TextInput = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BROWSER_STREAM_TEXT_LIMIT),
  ),
})

/** The pane size in CSS px; only the controller's resize applies, clamped by the server. */
const ResizeInput = Schema.Struct({
  type: Schema.Literal("resize"),
  width: Schema.Int,
  height: Schema.Int,
})

const NavigateInput = Schema.Struct({
  type: Schema.Literal("navigate"),
  url: NonEmptyString.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH)),
})

const HistoryInput = Schema.Struct({
  type: Schema.Literal("history"),
  delta: Schema.Literals([-1, 1]),
})

const ReloadInput = Schema.Struct({
  type: Schema.Literal("reload"),
  ignoreCache: Schema.optional(Schema.Boolean),
})

/** Chooses option `index` of the open `<select>` menu `id`. */
const SelectMenuInput = Schema.Struct({
  type: Schema.Literal("selectMenu"),
  id: Schema.String,
  index: NonNegativeInt,
})

/** Answers the external-app prompt `id`; `open` means the viewer opened the link itself. */
const ExternalAppInput = Schema.Struct({
  type: Schema.Literal("externalApp"),
  id: Schema.String,
  open: Schema.Boolean,
})

export const BrowserStreamInput = Schema.Union([
  AckInput,
  TakeControlInput,
  ReleaseControlInput,
  DialogInput,
  MouseInput,
  WheelInput,
  KeyInput,
  TextInput,
  ResizeInput,
  NavigateInput,
  HistoryInput,
  ReloadInput,
  StopLoadingInput,
  SelectMenuInput,
  ExternalAppInput,
])
export type BrowserStreamInput = typeof BrowserStreamInput.Type

// ── Viewer output ─────────────────────────────────────────────────────────

/** The one pending modal page prompt of a tab. */
export const BrowserStreamDialog = Schema.Struct({
  type: Schema.Literals(["alert", "confirm", "prompt", "beforeunload", "auth"]),
  message: DialogText,
  defaultValue: DialogText,
  /** The page origin, or `''` for `about:` pages, so the UI can write "<origin> says". */
  origin: Schema.String,
  authChallengeId: Schema.optional(Schema.String),
})
export type BrowserStreamDialog = typeof BrowserStreamDialog.Type

export const BrowserStreamController = Schema.Literals([
  "you",
  "another-viewer",
  "agent",
  "unclaimed",
])
export type BrowserStreamController = typeof BrowserStreamController.Type

export const BrowserStreamAgent = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
})
export type BrowserStreamAgent = typeof BrowserStreamAgent.Type

const TabOutput = Schema.Struct({
  type: Schema.Literal("tab"),
  snapshot: BrowserTabSnapshot,
})

const ViewportOutput = Schema.Struct({
  type: Schema.Literal("viewport"),
  width: PositiveInt,
  height: PositiveInt,
})

const ControlOutput = Schema.Struct({
  type: Schema.Literal("control"),
  canOperate: Schema.Boolean,
  controller: BrowserStreamController,
  agent: Schema.NullOr(BrowserStreamAgent),
  generation: NonNegativeInt,
  dialog: Schema.NullOr(BrowserStreamDialog),
})

const FileChooserOutput = Schema.Struct({
  type: Schema.Literal("fileChooser"),
  id: Schema.String,
  multiple: Schema.Boolean,
  accept: Schema.String.check(Schema.isMaxLength(BROWSER_FILE_CHOOSER_ACCEPT_LIMIT)),
})

const FileChooserClosedOutput = Schema.Struct({
  type: Schema.Literal("fileChooserClosed"),
  id: Schema.String,
})

export const BrowserSelectMenuOption = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(BROWSER_SELECT_MENU_LABEL_LIMIT)),
  disabled: Schema.Boolean,
})
export type BrowserSelectMenuOption = typeof BrowserSelectMenuOption.Type

/** Geometry is the `<select>` box in page CSS px. `selectedIndex` is -1 when nothing is selected. */
const SelectMenuOutput = Schema.Struct({
  type: Schema.Literal("selectMenu"),
  id: Schema.String,
  options: Schema.Array(BrowserSelectMenuOption).check(
    Schema.isMaxLength(BROWSER_SELECT_MENU_OPTION_LIMIT),
  ),
  selectedIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
})

const SelectMenuClosedOutput = Schema.Struct({
  type: Schema.Literal("selectMenuClosed"),
  id: Schema.String,
})

const ExternalAppOutput = Schema.Struct({
  type: Schema.Literal("externalApp"),
  id: Schema.String,
  url: Schema.String.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH)),
  /** Without the trailing colon, e.g. `mailto`. */
  scheme: Schema.String,
  origin: Schema.String,
})

const ExternalAppClosedOutput = Schema.Struct({
  type: Schema.Literal("externalAppClosed"),
  id: Schema.String,
})

/** The shown tab adopted a popup as tab `tabId`. */
const PopupOutput = Schema.Struct({
  type: Schema.Literal("popup"),
  tabId: BrowserTabId,
})

const StatsOutput = Schema.Struct({
  type: Schema.Literal("stats"),
  latencyMs: NonNegativeInt,
})

/** Where an agent's pointer is about to act, in page CSS px (PAN-6042, t3code `pointer`). */
const PointerOutput = Schema.Struct({
  type: Schema.Literal("pointer"),
  phase: Schema.Literals(["move", "click"]),
  x: Schema.Finite,
  y: Schema.Finite,
  sequence: NonNegativeInt,
})

/** Sent once before close 4503. */
const UnavailableOutput = Schema.Struct({
  type: Schema.Literal("unavailable"),
  reason: BrowserEngineFailureReason,
  message: Schema.String,
  fixCommand: Schema.NullOr(Schema.String),
  libraries: Schema.optional(Schema.Array(Schema.String)),
})

/** The JSON text messages the server sends a viewer. Frames travel as binary messages. */
export const BrowserViewerOutput = Schema.Union([
  TabOutput,
  ViewportOutput,
  ControlOutput,
  FileChooserOutput,
  FileChooserClosedOutput,
  SelectMenuOutput,
  SelectMenuClosedOutput,
  ExternalAppOutput,
  ExternalAppClosedOutput,
  PopupOutput,
  StatsOutput,
  PointerOutput,
  UnavailableOutput,
])
export type BrowserViewerOutput = typeof BrowserViewerOutput.Type
