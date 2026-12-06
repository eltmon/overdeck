// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/shared/src/previewViewport.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6): turns a `browser_resize` request into a viewport
// setting. Port of t3code's `resolvePreviewViewport`. Adaptations: P3 (PAN-6039) owns the preset
// table (`BROWSER_VIEWPORT_PRESETS`, browser-chrome.ts) and the `Fill | Preset | Freeform`
// setting (browser.ts), so this file keeps only the resolver; a preset keeps its orientation in
// the setting (P3's `fixedViewportSize` swaps the sides) instead of t3code's swapped size; the
// resolver takes a structural input so this file does not import the automation contract.
import {
  BROWSER_VIEWPORT_PRESET_IDS,
  type BrowserViewportOrientation,
  type BrowserViewportPresetId,
  type BrowserViewportSetting,
} from "./browser"

/** The fields of a resize request the resolver reads (`BrowserAutomationResizeInput` satisfies it). */
export interface BrowserViewportResizeRequest {
  readonly mode: "fill" | "freeform" | "preset"
  readonly preset?: BrowserViewportPresetId | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly orientation?: BrowserViewportOrientation | undefined
}

export function resolveBrowserViewport(input: BrowserViewportResizeRequest): BrowserViewportSetting {
  if (input.mode === "fill") return { _tag: "Fill" }
  if (input.mode === "preset" && input.preset !== undefined) {
    if (!(BROWSER_VIEWPORT_PRESET_IDS as readonly string[]).includes(input.preset)) {
      throw new Error(`Unknown browser viewport preset: ${input.preset}`)
    }
    return { _tag: "Preset", presetId: input.preset, orientation: input.orientation ?? "portrait" }
  }
  if (input.width === undefined || input.height === undefined) {
    throw new Error("Custom browser viewport requires width and height")
  }
  return { _tag: "Freeform", width: input.width, height: input.height }
}
