/**
 * The timelapse player's theme from the dashboard's CSS tokens (PAN-6669 D11).
 *
 * The player parses only hex and rgb()/rgba() colors, while the dashboard's
 * tokens include oklch() and color-mix(). Each color token is converted by
 * drawing it on a 1x1 canvas and reading the pixel back. A token that cannot
 * be converted is left out, so the player uses its own default for it.
 */
import type { ThemeTokens } from '@overdeck/timelapse'

/** Converts a CSS color to `rgba(r,g,b,a)`, or null when it cannot. */
export type ColorProbe = (cssColor: string) => string | null

const COLOR_TOKENS: ReadonlyArray<[keyof ThemeTokens, string]> = [
  ['background', '--background'],
  ['text', '--foreground'],
  ['mutedText', '--muted-foreground'],
  ['accent', '--primary'],
  ['edge', '--border'],
  ['directory', '--faint-foreground'],
]

const FONT_TOKENS: ReadonlyArray<[keyof ThemeTokens, string]> = [
  ['fontFamily', '--font-sans'],
  ['monoFontFamily', '--font-mono-ui'],
]

let canvasContext: CanvasRenderingContext2D | null | undefined

/** The canvas probe: paints the color on a 1x1 canvas and reads the pixel. */
export function canvasColorProbe(cssColor: string): string | null {
  if (canvasContext === undefined) {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    canvasContext = canvas.getContext('2d', { willReadFrequently: true })
  }
  const ctx = canvasContext
  if (!ctx) return null
  // An invalid color leaves fillStyle unchanged; a sentinel detects that.
  ctx.fillStyle = '#010203'
  ctx.fillStyle = cssColor
  if (ctx.fillStyle === '#010203' && cssColor.replace(/\s/g, '').toLowerCase() !== '#010203') return null
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
  return `rgba(${r},${g},${b},${Math.round((a / 255) * 1000) / 1000})`
}

export function timelapseTheme(
  probe: ColorProbe = canvasColorProbe,
  root: HTMLElement = document.documentElement,
): Partial<ThemeTokens> {
  const style = getComputedStyle(root)
  const theme: Partial<Record<keyof ThemeTokens, string>> = {}
  for (const [key, token] of COLOR_TOKENS) {
    const value = style.getPropertyValue(token).trim()
    if (!value) continue
    const converted = probe(value)
    if (converted) theme[key] = converted
  }
  for (const [key, token] of FONT_TOKENS) {
    const value = style.getPropertyValue(token).trim()
    if (value) theme[key] = value
  }
  return theme as Partial<ThemeTokens>
}
