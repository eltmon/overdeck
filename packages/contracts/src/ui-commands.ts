// UI commands (PAN-5349 O-D4): short-lived server-to-browser instructions,
// such as "open this path". Streamed on `pan.subscribeUiCommands` and never
// stored, unlike domain events.
import { Schema } from "effect"

import { BrowserTabId, BrowserTabOwner } from "./browser"

/** A portable link's `ref` against the checkout it opened in (PAN-6657 FR-5). */
export const UiOpenRefNotice = Schema.Struct({
  linkRef: Schema.String,
  /** The checkout's HEAD commit, full sha. */
  localCommit: Schema.String,
  state: Schema.Literals(["changed", "missing"]),
  /** The link's ref resolved to a full commit id (PAN-6706); absent for state "missing". */
  linkCommit: Schema.optional(Schema.String),
})
export type UiOpenRefNotice = typeof UiOpenRefNotice.Type

/** The server's answer for a path: which deck, root and file or folder to show. */
export const UiOpenResolution = Schema.Struct({
  /** The registered project key (`projects.yaml`), as root ids use it. */
  projectKey: Schema.String,
  /** The deck the dashboard keys this project by: its name, or its key when it has none (PAN-5398). */
  deckKey: Schema.String,
  rootId: Schema.String,
  /** POSIX path relative to the root folder; `''` for the root itself. */
  relPath: Schema.String,
  kind: Schema.Literals(["file", "dir"]),
  line: Schema.optional(Schema.Number),
  column: Schema.optional(Schema.Number),
  /** Set when a portable link's `ref` differs from, or is missing in, this checkout (PAN-6657). */
  refNotice: Schema.optional(UiOpenRefNotice),
})
export type UiOpenResolution = typeof UiOpenResolution.Type

function shortRef(ref: string): string {
  return /^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 7) : ref
}

/** The warning shown after a portable link opened at a different version (PAN-6657). */
export function refNoticeText(notice: UiOpenRefNotice, kind: "file" | "dir"): string {
  const noun = kind === "dir" ? "folder" : "file"
  const local = shortRef(notice.localCommit)
  const linked = shortRef(notice.linkRef)
  if (notice.state === "changed") {
    return `This ${noun} is at ${local}; the link was made at ${linked}, and the ${noun} has changed since.`
  }
  return `The link was made at ${linked}, which this checkout doesn't have. Showing the ${noun} at ${local}.`
}

/** The deck key the project switcher selects for a registered project: its name, or its key (PAN-5398). */
export function projectDeckKey(project: { readonly key: string; readonly name?: string | null }): string {
  return project.name ?? project.key
}

/** The sentence `pan open` prints and the dashboard toasts after an open (PAN-5398). */
export function uiOpenSummary(resolution: Pick<UiOpenResolution, "deckKey" | "rootId" | "relPath">): string {
  const { deckKey, rootId, relPath } = resolution
  if (relPath) return `Opened ${relPath} in ${deckKey}`
  if (rootId.startsWith("issue:")) return `Opened the ${rootId.slice("issue:".length)} workspace in ${deckKey}`
  return `Opened root folder in ${deckKey}`
}

/** Open a path in a deck (`pan open`). */
export const UiOpenPathCommand = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("open-path"),
  resolution: UiOpenResolution,
})
export type UiOpenPathCommand = typeof UiOpenPathCommand.Type

/**
 * Open an xBRIEF plan that lies outside every explorer root in the plan viewer
 * (PAN-7058). The command names the file only: the tab reads it through
 * `pan.readFileAtPath`, which applies the file-access limits.
 */
export const UiOpenXbriefCommand = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("open-xbrief"),
  path: Schema.String,
})
export type UiOpenXbriefCommand = typeof UiOpenXbriefCommand.Type

/**
 * Show a browser tab an agent opened (PAN-6042 D-16). The dashboard opens or
 * retargets the owner's browser pane without focusing the window; `deckKey`
 * null means the active deck.
 */
export const UiRevealBrowserTabCommand = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("reveal-browser-tab"),
  tabId: BrowserTabId,
  owner: BrowserTabOwner,
  deckKey: Schema.NullOr(Schema.String),
  label: Schema.String,
})
export type UiRevealBrowserTabCommand = typeof UiRevealBrowserTabCommand.Type

/** One UI command. `id` is a random UUID that tabs use to dedupe handling. */
export const UiCommand = Schema.Union([UiOpenPathCommand, UiOpenXbriefCommand, UiRevealBrowserTabCommand])
export type UiCommand = typeof UiCommand.Type
