// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: packages/shared/src/previewViewport.ts @ 3001ddd865
// upstream: packages/contracts/src/preview.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6): the device presets and the
// viewport setting `browser_resize` uses. Port of t3code's preset table and
// `resolvePreviewViewport` with `Preview` renamed to `Browser`, plus the
// preset ids and the `fill | freeform | preset` setting union from
// t3code's `preview.ts`. Adaptations: t3code's legacy stored preset ids are
// dropped (Overdeck never stored a setting); the dimension and area limits
// are the `BROWSER_VIEWPORT_*` constants of `./browser`; the resolver takes a
// structural input so this file stays a leaf (no import of the automation
// contract, which imports the preset ids from here).
import { Schema } from "effect"

import {
  BROWSER_VIEWPORT_MAX_AREA,
  BROWSER_VIEWPORT_MAX_DIMENSION,
  BROWSER_VIEWPORT_MIN_DIMENSION,
} from "./browser"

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
] as const

export const BrowserViewportPresetId = Schema.Literals(BROWSER_VIEWPORT_PRESET_IDS)
export type BrowserViewportPresetId = typeof BrowserViewportPresetId.Type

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

const BrowserViewportSettingSize = {
  width: BrowserViewportDimension,
  height: BrowserViewportDimension,
}

/** How a tab's viewport is sized: fill the pane, a custom size, or a device preset. */
export const BrowserViewportSetting = Schema.Union([
  Schema.TaggedStruct("fill", {}),
  Schema.TaggedStruct("freeform", {
    ...BrowserViewportSettingSize,
  }).check(viewportAreaFilter),
  Schema.TaggedStruct("preset", {
    ...BrowserViewportSettingSize,
    presetId: BrowserViewportPresetId,
  }).check(viewportAreaFilter),
])
export type BrowserViewportSetting = typeof BrowserViewportSetting.Type

export const FILL_BROWSER_VIEWPORT = {
  _tag: "fill",
} as const satisfies BrowserViewportSetting

/** A measured viewport; fill mode can measure below the selectable minimum. */
export const BrowserRenderedViewportSize = Schema.Struct({
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
})
export type BrowserRenderedViewportSize = typeof BrowserRenderedViewportSize.Type

export interface BrowserViewportPreset {
  readonly id: BrowserViewportPresetId
  readonly label: string
  readonly category: "Desktop" | "Tablet" | "Phone"
  readonly detail: string
  readonly width: number
  readonly height: number
}

type BrowserViewportPresetDefinition = Omit<BrowserViewportPreset, "id">

// Chromium EmulatedDevices.ts CSS viewport sizes in Chrome DevTools default-device order.
const BROWSER_VIEWPORT_PRESET_DEFINITIONS = {
  "iphone-se": {
    label: "iPhone SE",
    category: "Phone",
    detail: "375 × 667",
    width: 375,
    height: 667,
  },
  "iphone-xr": {
    label: "iPhone XR",
    category: "Phone",
    detail: "414 × 896",
    width: 414,
    height: 896,
  },
  "iphone-12-pro": {
    label: "iPhone 12 Pro",
    category: "Phone",
    detail: "390 × 844",
    width: 390,
    height: 844,
  },
  "iphone-14-pro-max": {
    label: "iPhone 14 Pro Max",
    category: "Phone",
    detail: "430 × 932",
    width: 430,
    height: 932,
  },
  "pixel-7": {
    label: "Pixel 7",
    category: "Phone",
    detail: "412 × 915",
    width: 412,
    height: 915,
  },
  "samsung-galaxy-s8-plus": {
    label: "Samsung Galaxy S8+",
    category: "Phone",
    detail: "360 × 740",
    width: 360,
    height: 740,
  },
  "samsung-galaxy-s20-ultra": {
    label: "Samsung Galaxy S20 Ultra",
    category: "Phone",
    detail: "412 × 915",
    width: 412,
    height: 915,
  },
  "ipad-mini": {
    label: "iPad Mini",
    category: "Tablet",
    detail: "768 × 1024",
    width: 768,
    height: 1024,
  },
  "ipad-air": {
    label: "iPad Air",
    category: "Tablet",
    detail: "820 × 1180",
    width: 820,
    height: 1180,
  },
  "ipad-pro": {
    label: "iPad Pro",
    category: "Tablet",
    detail: "1024 × 1366",
    width: 1024,
    height: 1366,
  },
  "surface-pro-7": {
    label: "Surface Pro 7",
    category: "Tablet",
    detail: "912 × 1368",
    width: 912,
    height: 1368,
  },
  "surface-duo": {
    label: "Surface Duo",
    category: "Phone",
    detail: "540 × 720",
    width: 540,
    height: 720,
  },
  "galaxy-z-fold-5": {
    label: "Galaxy Z Fold 5",
    category: "Phone",
    detail: "344 × 882",
    width: 344,
    height: 882,
  },
  "asus-zenbook-fold": {
    label: "Asus Zenbook Fold",
    category: "Tablet",
    detail: "853 × 1280",
    width: 853,
    height: 1280,
  },
  "samsung-galaxy-a51-71": {
    label: "Samsung Galaxy A51/71",
    category: "Phone",
    detail: "412 × 914",
    width: 412,
    height: 914,
  },
  "nest-hub": {
    label: "Nest Hub",
    category: "Tablet",
    detail: "1024 × 600",
    width: 1024,
    height: 600,
  },
  "nest-hub-max": {
    label: "Nest Hub Max",
    category: "Tablet",
    detail: "1280 × 800",
    width: 1280,
    height: 800,
  },
} as const satisfies Record<BrowserViewportPresetId, BrowserViewportPresetDefinition>

export const BROWSER_VIEWPORT_PRESETS: ReadonlyArray<BrowserViewportPreset> =
  BROWSER_VIEWPORT_PRESET_IDS.map((id) => ({
    id,
    ...BROWSER_VIEWPORT_PRESET_DEFINITIONS[id],
  }))

/** The fields of a resize request the resolver reads (`BrowserAutomationResizeInput` satisfies it). */
export interface BrowserViewportResizeRequest {
  readonly mode: "fill" | "freeform" | "preset"
  readonly preset?: BrowserViewportPresetId | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly orientation?: "portrait" | "landscape" | undefined
}

export function resolveBrowserViewport(input: BrowserViewportResizeRequest): BrowserViewportSetting {
  if (input.mode === "fill") return { _tag: "fill" }
  if (input.mode === "preset" && input.preset !== undefined) {
    const preset = BROWSER_VIEWPORT_PRESETS.find((candidate) => candidate.id === input.preset)
    if (!preset) throw new Error(`Unknown browser viewport preset: ${input.preset}`)
    const landscape = input.orientation === "landscape"
    const portrait = input.orientation === "portrait"
    const nativePortrait = preset.height >= preset.width
    const shouldSwap = (landscape && nativePortrait) || (portrait && !nativePortrait)
    return {
      _tag: "preset",
      width: shouldSwap ? preset.height : preset.width,
      height: shouldSwap ? preset.width : preset.height,
      presetId: preset.id,
    }
  }
  if (input.width === undefined || input.height === undefined) {
    throw new Error("Custom browser viewport requires width and height")
  }
  return {
    _tag: "freeform",
    width: input.width,
    height: input.height,
  }
}
