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
// `clipboard` (P3) and `download` (P3/P7) are not part of P2; `probe` arrived with P15
// (PAN-6051): the phone asks whether the point under a tap is editable;
// `pointer` arrived with P6 (PAN-6042). Overdeck additions: the `tab`, `stats`, `unavailable` and
// `externalApp(Closed)` and `dashboardHandoff(Closed)` outputs, the
// `externalApp` and `dashboardHandoff` inputs, `back`/`forward` mouse buttons,
// the agent identity on `control` and the dialog `origin`. P16 (PAN-6052) adds the
// `recordingState`, `documentPage` and `documentNotice` outputs. P12 (PAN-6048) adds the
// `extension*` inputs and outputs and the context menu's `extensionItems`.
import { Schema } from "effect"
import {
  BROWSER_URL_MAX_LENGTH,
  BrowserEngineFailureReason,
  BrowserTabId,
  BrowserTabSnapshot,
  BrowserViewportSetting,
} from "./browser"
import {
  BROWSER_CLIPBOARD_MAX_IMAGE_BYTES,
  BROWSER_CLIPBOARD_MAX_TEXT,
  BROWSER_CONTEXT_MENU_SELECTION_MAX,
  BROWSER_DOWNLOADS_PER_TAB,
  BROWSER_DROP_MAX_FILES,
  BROWSER_FIND_MAX_TEXT,
  BrowserDownloadItem,
  BrowserFindResult,
} from "./browser-chrome"
import { BrowserAppearance } from "./browser-profile"
import { BOT_PLATFORM_IDS, DASHBOARD_HANDOFF_ROUTES } from "./dashboard-handoff"
import { BROWSER_DESIGN_STREAM_INPUTS, BROWSER_DESIGN_VIEWER_OUTPUTS } from "./browser-design"
import { BROWSER_PASSWORD_STREAM_INPUTS, BROWSER_PASSWORD_VIEWER_OUTPUTS } from "./browser-passwords"
import { BROWSER_RECORDING_FRAME_RATES, BrowserCapture, BrowserRecordingEndReason } from "./browser-capture"
import {
  BrowserExtensionId,
  BrowserExtensionMenuItem,
  BrowserExtensionPartitionState,
  BrowserExtensionToolbarItem,
} from "./browser-extension"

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

/** PAN-6219: answers the dashboard hand-off prompt `id`; `open` means the viewer opened the route itself. */
const DashboardHandoffInput = Schema.Struct({
  type: Schema.Literal("dashboardHandoff"),
  id: Schema.String,
  open: Schema.Boolean,
})

// ── PAN-6039 (P3) chrome inputs ───────────────────────────────────────────

/** Changes the tab's viewport, its site's zoom or appearance, or its mute; any viewer that can operate. */
const AdjustInput = Schema.Struct({
  type: Schema.Literal("adjust"),
  viewport: Schema.optional(BrowserViewportSetting),
  zoom: Schema.optional(Schema.Literals(["in", "out", "reset"])),
  appearance: Schema.optional(BrowserAppearance),
  muted: Schema.optional(Schema.Boolean),
})

/** Asks for a drop ticket before the files are POSTed (D-19); `x`/`y` in page CSS px. */
const DropStartInput = Schema.Struct({
  type: Schema.Literal("dropStart"),
  x: Schema.Finite,
  y: Schema.Finite,
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: BROWSER_DROP_MAX_FILES })),
})

const FindInput = Schema.Struct({
  type: Schema.Literal("find"),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BROWSER_FIND_MAX_TEXT)),
  forward: Schema.Boolean,
  /** Move to the next match of the same text instead of starting a new search. */
  findNext: Schema.Boolean,
})

const FindStopInput = Schema.Struct({ type: Schema.Literal("findStop") })

/** Runs an edit command in the page as a real keystroke (D-10). */
const EditCommandInput = Schema.Struct({
  type: Schema.Literal("editCommand"),
  command: Schema.Literals(["undo", "redo", "cut", "copy", "paste", "selectAll"]),
})

/** An image action, or Inspect (PAN-6049), of the context menu `menuId`. */
const ContextActionInput = Schema.Struct({
  type: Schema.Literal("contextAction"),
  menuId: Schema.String,
  action: Schema.Literals(["copyImage", "saveImage", "inspect"]),
})

/** A rich paste from the viewer's clipboard. */
const PasteInput = Schema.Struct({
  type: Schema.Literal("paste"),
  text: Schema.String.check(Schema.isMaxLength(BROWSER_CLIPBOARD_MAX_TEXT)),
  html: Schema.optional(Schema.String.check(Schema.isMaxLength(BROWSER_CLIPBOARD_MAX_TEXT))),
})

// ── PAN-6048 (P12) extension inputs ───────────────────────────────────────

/** Longest id or name an extension input carries (menu ids, item ids, commands, requests). */
const BROWSER_EXTENSION_INPUT_TOKEN_MAX = 256
const ExtensionToken = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(BROWSER_EXTENSION_INPUT_TOKEN_MAX),
)

/** A toolbar click: opens the popup or fires `action.onClicked` (D-13). */
const ExtensionActionInput = Schema.Struct({
  type: Schema.Literal("extensionAction"),
  extensionId: BrowserExtensionId,
})

const ExtensionSidePanelInput = Schema.Struct({
  type: Schema.Literal("extensionSidePanel"),
  extensionId: BrowserExtensionId,
  open: Schema.Boolean,
})

const ExtensionOptionsInput = Schema.Struct({
  type: Schema.Literal("extensionOptions"),
  extensionId: BrowserExtensionId,
})

const ExtensionPinInput = Schema.Struct({
  type: Schema.Literal("extensionPin"),
  extensionId: BrowserExtensionId,
  pinned: Schema.Boolean,
})

/** An extension item of the context menu `menuId` was chosen. */
const ExtensionMenuActionInput = Schema.Struct({
  type: Schema.Literal("extensionMenuAction"),
  menuId: ExtensionToken,
  extensionId: BrowserExtensionId,
  itemId: ExtensionToken,
})

/** A `chrome.commands` shortcut the pane matched (D-23). */
const ExtensionCommandInput = Schema.Struct({
  type: Schema.Literal("extensionCommand"),
  extensionId: BrowserExtensionId,
  command: ExtensionToken,
})

/** The answer to a `permissions` prompt (D-10). */
const ExtensionPromptAnswerInput = Schema.Struct({
  type: Schema.Literal("extensionPromptAnswer"),
  requestId: ExtensionToken,
  allow: Schema.Boolean,
})

/** A click on an extension notification toast (D-22). */
const ExtensionNotificationClickInput = Schema.Struct({
  type: Schema.Literal("extensionNotificationClick"),
  extensionId: BrowserExtensionId,
  notificationId: ExtensionToken,
})

/**
 * PAN-6051 (P15): is the page point under a tap editable? Answered with a `probe` output to the
 * asking viewer only, outside the input queue, so the phone can raise its keyboard on touch end.
 */
const ProbeInput = Schema.Struct({
  type: Schema.Literal("probe"),
  x: Schema.Finite,
  y: Schema.Finite,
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
  DashboardHandoffInput,
  AdjustInput,
  DropStartInput,
  FindInput,
  FindStopInput,
  EditCommandInput,
  ContextActionInput,
  PasteInput,
  ExtensionActionInput,
  ExtensionSidePanelInput,
  ExtensionOptionsInput,
  ExtensionPinInput,
  ExtensionMenuActionInput,
  ExtensionCommandInput,
  ExtensionPromptAnswerInput,
  ExtensionNotificationClickInput,
  ProbeInput,
  // PAN-6040: Design Mode commands (browser-design.ts).
  ...BROWSER_DESIGN_STREAM_INPUTS,
  // PAN-6046: saved-password answers and fills, and passkey cancel (browser-passwords.ts).
  ...BROWSER_PASSWORD_STREAM_INPUTS,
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

/** PAN-6219: a viewer's click on an allow-listed dashboard link; the client builds the path from the ids (D-9). */
const DashboardHandoffOutput = Schema.Struct({
  type: Schema.Literal("dashboardHandoff"),
  id: Schema.String,
  route: Schema.Literals(DASHBOARD_HANDOFF_ROUTES),
  connect: Schema.NullOr(Schema.Literals(BOT_PLATFORM_IDS)),
  /** The page that holds the link, for display. */
  origin: Schema.String,
})

const DashboardHandoffClosedOutput = Schema.Struct({
  type: Schema.Literal("dashboardHandoffClosed"),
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

// ── PAN-6039 (P3) chrome outputs ──────────────────────────────────────────

/** The owner's non-hidden tabs, oldest first (D-3). */
const TabsOutput = Schema.Struct({
  type: Schema.Literal("tabs"),
  tabs: Schema.Array(BrowserTabSnapshot),
})

/** The link under the pointer, or null when it left the link. */
const LinkHoverOutput = Schema.Struct({
  type: Schema.Literal("linkHover"),
  url: Schema.NullOr(Schema.String.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH))),
})

/** A page-first shortcut the page did not handle; the pane runs the browser action. */
const ShortcutOutput = Schema.Struct({
  type: Schema.Literal("shortcut"),
  action: Schema.Literals(["find", "zoomIn", "zoomOut", "zoomReset"]),
})

/** The page did not handle a right-click; `x`/`y` in page CSS px. */
const ContextMenuOutput = Schema.Struct({
  type: Schema.Literal("contextMenu"),
  id: Schema.String,
  x: Schema.Finite,
  y: Schema.Finite,
  linkUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH))),
  imageUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(BROWSER_URL_MAX_LENGTH))),
  selectionText: Schema.String.check(Schema.isMaxLength(BROWSER_CONTEXT_MENU_SELECTION_MAX)),
  editable: Schema.Boolean,
  /** Items extensions added through `chrome.contextMenus`, grouped by extension (PAN-6048). */
  extensionItems: Schema.optional(Schema.Array(BrowserExtensionMenuItem)),
})

/** Text or an image the page copied, for the controller's clipboard. */
const ClipboardOutput = Schema.Struct({
  type: Schema.Literal("clipboard"),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(BROWSER_CLIPBOARD_MAX_TEXT))),
  image: Schema.optional(
    Schema.Struct({
      mime: Schema.String,
      base64: Schema.String.check(Schema.isMaxLength(Math.ceil(BROWSER_CLIPBOARD_MAX_IMAGE_BYTES / 3) * 4)),
    }),
  ),
})

const FindResultOutput = Schema.Struct({
  type: Schema.Literal("findResult"),
  ...BrowserFindResult.fields,
})

const DownloadsOutput = Schema.Struct({
  type: Schema.Literal("downloads"),
  items: Schema.Array(BrowserDownloadItem).check(Schema.isMaxLength(BROWSER_DOWNLOADS_PER_TAB)),
})

/** Answers `dropStart`: POST the files to `/api/browser/tabs/:tabId/drop/:id` before `expiresAt`. */
const DropTicketOutput = Schema.Struct({
  type: Schema.Literal("dropTicket"),
  id: Schema.String,
  expiresAt: Schema.String,
})

// ── PAN-6052 (P16) capture and document outputs ───────────────────────────

/**
 * The tab's recording, sent to every viewer on attach and on each change. `recording` is the
 * running recording or null; `ended` describes the recording that just ended (null otherwise).
 */
const RecordingStateOutput = Schema.Struct({
  type: Schema.Literal("recordingState"),
  recording: Schema.NullOr(
    Schema.Struct({
      /** ISO 8601. */
      startedAt: Schema.String,
      /** ISO 8601: when the time limit stops the recording. */
      endsAt: Schema.String,
      by: Schema.Literals(["user", "agent"]),
      frameRate: Schema.Literals(BROWSER_RECORDING_FRAME_RATES),
      showInput: Schema.Boolean,
    }),
  ),
  ended: Schema.NullOr(
    Schema.Struct({
      reason: BrowserRecordingEndReason,
      capture: Schema.NullOr(BrowserCapture),
      message: Schema.String,
    }),
  ),
})

/** The local document the tab shows (null on a web page); the omnibox shows `address`. */
const DocumentPageOutput = Schema.Struct({
  type: Schema.Literal("documentPage"),
  document: Schema.NullOr(
    Schema.Struct({
      /** `file:///<absolute path>`. */
      address: Schema.String,
      name: Schema.String,
      /** An `.html`/`.htm` file, which Share as artifact accepts. */
      shareable: Schema.Boolean,
    }),
  ),
})

/** A document could not be served or left (expired link, blocked exit); the pane shows it as a notice. */
const DocumentNoticeOutput = Schema.Struct({
  type: Schema.Literal("documentNotice"),
  message: Schema.String,
})

// ── PAN-6048 (P12) extension outputs ──────────────────────────────────────
// All controller only, except `extensionToolbar`, which every viewer gets.

/** The shown tab's extension toolbar and its partition's extension state. */
const ExtensionToolbarOutput = Schema.Struct({
  type: Schema.Literal("extensionToolbar"),
  items: Schema.Array(BrowserExtensionToolbarItem),
  state: BrowserExtensionPartitionState,
  message: Schema.NullOr(Schema.String),
})

/** A popup or side panel opened; stream it from `/ws/browser-extension?tabId=&surfaceId=`. */
const ExtensionSurfaceOpenOutput = Schema.Struct({
  type: Schema.Literal("extensionSurface"),
  surfaceId: NonEmptyString,
  kind: Schema.Literals(["popup", "sidePanel"]),
  extensionId: BrowserExtensionId,
  name: Schema.String,
  /** The toolbar icon a popup floats under; null for side panels. */
  anchorExtensionId: Schema.NullOr(BrowserExtensionId),
  width: NonNegativeInt,
  height: NonNegativeInt,
})

/** A popup or side panel closed. */
const ExtensionSurfaceClosedOutput = Schema.Struct({
  type: Schema.Literal("extensionSurface"),
  surfaceId: NonEmptyString,
  closed: Schema.Literal(true),
  reason: Schema.String,
})

/** A prompt a person must answer: an optional-permission request or an install from the store page. */
const ExtensionPromptOutput = Schema.Struct({
  type: Schema.Literal("extensionPrompt"),
  requestId: NonEmptyString,
  kind: Schema.Literals(["permissions", "install"]),
  extensionId: BrowserExtensionId,
  name: Schema.String,
  warnings: Schema.Array(Schema.String),
  hostAccess: Schema.Array(Schema.String),
})

/** Another viewer answered the prompt, or it timed out. */
const ExtensionPromptClosedOutput = Schema.Struct({
  type: Schema.Literal("extensionPromptClosed"),
  requestId: NonEmptyString,
})

/** The shown tab is a Web Store detail page: show the **Add to Overdeck** bar. */
const ExtensionStoreOfferOutput = Schema.Struct({
  type: Schema.Literal("extensionStoreOffer"),
  extensionId: BrowserExtensionId,
  installed: Schema.Boolean,
})

/** The shown tab left the Web Store detail page: hide the bar. */
const ExtensionStoreOfferClearedOutput = Schema.Struct({
  type: Schema.Literal("extensionStoreOffer"),
  extensionId: Schema.Null,
})

/** Something an extension tried that Overdeck cannot do (for example `chrome.identity`, D-21). */
const ExtensionNoticeOutput = Schema.Struct({
  type: Schema.Literal("extensionNotice"),
  extensionId: BrowserExtensionId,
  name: Schema.String,
  text: Schema.String,
})

/** A `chrome.notifications` create or update, shown as a dashboard toast (D-22). */
const ExtensionNotificationOutput = Schema.Struct({
  type: Schema.Literal("extensionNotification"),
  extensionId: BrowserExtensionId,
  name: Schema.String,
  notificationId: Schema.String,
  title: Schema.String,
  message: Schema.String,
})

/** PAN-6051 (P15): the answer to a `probe` input, sent only to the viewer that asked. */
const ProbeOutput = Schema.Struct({
  type: Schema.Literal("probe"),
  x: Schema.Finite,
  y: Schema.Finite,
  editable: Schema.Boolean,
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
  DashboardHandoffOutput,
  DashboardHandoffClosedOutput,
  PopupOutput,
  StatsOutput,
  PointerOutput,
  UnavailableOutput,
  TabsOutput,
  LinkHoverOutput,
  ShortcutOutput,
  ContextMenuOutput,
  ClipboardOutput,
  FindResultOutput,
  DownloadsOutput,
  DropTicketOutput,
  RecordingStateOutput,
  DocumentPageOutput,
  DocumentNoticeOutput,
  ExtensionToolbarOutput,
  ExtensionSurfaceOpenOutput,
  ExtensionSurfaceClosedOutput,
  ExtensionPromptOutput,
  ExtensionPromptClosedOutput,
  ExtensionStoreOfferOutput,
  ExtensionStoreOfferClearedOutput,
  ExtensionNoticeOutput,
  ExtensionNotificationOutput,
  ProbeOutput,
  // PAN-6040: Design Mode state, grab text and Grab clicks (browser-design.ts), controller only.
  ...BROWSER_DESIGN_VIEWER_OUTPUTS,
  // PAN-6046: save prompt, fill dropdown and result (person viewers), passkey request (every viewer).
  ...BROWSER_PASSWORD_VIEWER_OUTPUTS,
])
export type BrowserViewerOutput = typeof BrowserViewerOutput.Type
