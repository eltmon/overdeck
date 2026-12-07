/**
 * An extension's action popup (PAN-6048 §6, D-14): a floating panel under its pinned icon, or
 * under the Extensions button when the extension is not pinned, sized to the popup (the
 * surface's `size`). Escape and a press outside the panel close it (`{ type: "close" }`).
 * Rendered inside the Extensions button's root, which is the panel's positioning box.
 */
import { useEffect, useRef } from 'react'

import type { BrowserExtensionSurfaceOpen } from '../browserChromeContext'
import styles from './BrowserExtensions.module.css'
import { useExtensionSurface } from './useExtensionSurface'

/** The `data-extension-anchor` of a pinned icon. */
export const extensionAnchorSelector = (extensionId: string) => `[data-extension-anchor="${extensionId}"]`

export interface BrowserExtensionPopupProps {
  readonly tabId: string | null
  readonly surface: BrowserExtensionSurfaceOpen
}

export function BrowserExtensionPopup({ tabId, surface }: BrowserExtensionPopupProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stream = useExtensionSurface(tabId, surface, canvasRef)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const { send } = stream

  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      if (!panelRef.current?.contains(event.target as Node)) send({ type: 'close' })
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [send])

  // Place the panel under the pinned icon: its right edge lines up with the icon's.
  const place = (panel: HTMLDivElement | null) => {
    panelRef.current = panel
    if (!panel || surface.anchorExtensionId === null) return
    const box = panel.offsetParent
    const anchor = box?.parentElement?.querySelector(extensionAnchorSelector(surface.anchorExtensionId))
    if (!box || !anchor) return
    panel.style.right = `${Math.max(0, box.getBoundingClientRect().right - anchor.getBoundingClientRect().right)}px`
  }

  return (
    <div
      ref={place}
      className={styles.popup}
      role="dialog"
      aria-label={surface.name}
      style={{ width: stream.size.width, height: stream.size.height }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        send({ type: 'close' })
      }}
    >
      <canvas
        ref={canvasRef}
        className={styles.surfaceCanvas}
        tabIndex={0}
        aria-label={`${surface.name} popup`}
        style={{ width: stream.size.width, height: stream.size.height }}
        {...stream.input}
        onKeyDown={(event) => {
          if (event.key === 'Escape') return
          stream.input.onKeyDown(event)
        }}
      />
    </div>
  )
}
