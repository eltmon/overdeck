/**
 * Ctrl/⌘+wheel zoom on the stream (PAN-6039). Stub of the chrome shell (§6.6): the
 * `zoom-appearance-ui` item fills it.
 */
import type { BrowserChromeContextValue } from './browserChromeContext'

export interface BrowserZoomInput {
  /** True when the wheel zoomed the page, so the stream sends no `wheel`. */
  readonly onCtrlWheel: (deltaY: number) => boolean
}

export function useBrowserZoomInput(_ctx: BrowserChromeContextValue): BrowserZoomInput {
  return { onCtrlWheel: () => false } // overdeck:p3-stub
}
