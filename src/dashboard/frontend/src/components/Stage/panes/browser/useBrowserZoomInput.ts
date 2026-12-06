/**
 * Ctrl/⌘+wheel zoom on the stream (PAN-6039 WI-24, FR-7): the wheel's delta accumulates and each
 * 100 px of it steps the site's zoom in (wheel up) or out (wheel down); the wheel is then not sent
 * to the page. The page-first zoom keys arrive as `shortcut` outputs (useBrowserChrome).
 */
import { useRef } from 'react'

import type { BrowserChromeContextValue } from './browserChromeContext'

export const ZOOM_WHEEL_STEP_PX = 100

export interface BrowserZoomInput {
  /** True when the wheel zoomed the page, so the stream sends no `wheel`. */
  readonly onCtrlWheel: (deltaY: number) => boolean
}

export function useBrowserZoomInput(ctx: BrowserChromeContextValue): BrowserZoomInput {
  const accumulated = useRef(0)
  return {
    onCtrlWheel: (deltaY) => {
      // A reversal starts over, so a small turn back is felt at once.
      if (Math.sign(deltaY) !== Math.sign(accumulated.current)) accumulated.current = 0
      accumulated.current += deltaY
      while (Math.abs(accumulated.current) >= ZOOM_WHEEL_STEP_PX) {
        const zoomIn = accumulated.current < 0
        ctx.actions.zoom(zoomIn ? 'in' : 'out')
        accumulated.current += zoomIn ? ZOOM_WHEEL_STEP_PX : -ZOOM_WHEEL_STEP_PX
      }
      return true
    },
  }
}
