// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/browser/BrowserViewportResizeHandles.tsx @ 797fc4471c1cffa7e78329e5451d072d374ff737
/**
 * Drag handles on the edges of a Freeform page frame (PAN-6039 WI-25, T3-8): the right edge sets
 * the width, the bottom edge the height, the corner both. A drag maps screen pixels to page
 * pixels through the frame's scale and sends one Freeform setting when it ends; arrow keys on a
 * focused handle step 10 px. Adapted from t3code: east, south and south-east only, on the
 * letterboxed stream frame.
 */
import { useState, type KeyboardEvent, type PointerEvent } from 'react'

import { useBrowserChromeContext } from './browserChromeContext'
import styles from './BrowserDeviceToolbar.module.css'
import { validViewportSize } from './BrowserDeviceToolbar'

type Direction = 'east' | 'south' | 'southeast'
const KEY_STEP = 10

export function BrowserViewportResizeHandles() {
  const { snapshot, canOperate, stream, actions } = useBrowserChromeContext()
  const [drag, setDrag] = useState<{ readonly width: number; readonly height: number } | null>(null)
  const setting = snapshot?.viewportSetting
  if (!canOperate || setting?._tag !== 'Freeform') return null
  const zoom = (snapshot?.zoomPercent ?? 100) / 100
  const layout = { x: 0, y: 0, width: Math.round(setting.width / zoom), height: Math.round(setting.height / zoom) }
  const frame = stream()?.pageBoxToLocal(layout) ?? null
  if (!frame || frame.width <= 0) return null
  // Screen px per page px.
  const scale = frame.width / setting.width
  const shown = drag ?? setting

  const resized = (direction: Direction, dx: number, dy: number) =>
    validViewportSize(
      direction === 'south' ? setting.width : Math.round(setting.width + dx / scale),
      direction === 'east' ? setting.height : Math.round(setting.height + dy / scale),
    )

  const start = (direction: Direction) => (event: PointerEvent<HTMLButtonElement>) => {
    event.preventDefault()
    const origin = { x: event.clientX, y: event.clientY }
    let last: { width: number; height: number } | null = null
    const move = (moveEvent: globalThis.PointerEvent) => {
      last = resized(direction, moveEvent.clientX - origin.x, moveEvent.clientY - origin.y) ?? last
      if (last) setDrag(last)
    }
    const end = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      setDrag(null)
      if (last) actions.setViewport({ _tag: 'Freeform', ...last })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
  }

  const key = (direction: Direction) => (event: KeyboardEvent<HTMLButtonElement>) => {
    const dx = event.key === 'ArrowRight' ? KEY_STEP : event.key === 'ArrowLeft' ? -KEY_STEP : 0
    const dy = event.key === 'ArrowDown' ? KEY_STEP : event.key === 'ArrowUp' ? -KEY_STEP : 0
    if (dx === 0 && dy === 0) return
    event.preventDefault()
    const next = resized(direction, dx * scale, dy * scale)
    if (next) actions.setViewport({ _tag: 'Freeform', ...next })
  }

  const right = frame.left + (shown.width * scale)
  const bottom = frame.top + (shown.height * scale)
  return (
    <>
      <button
        type="button"
        className={`${styles.handle} ${styles.east}`}
        style={{ left: right - 4, top: frame.top, height: shown.height * scale }}
        aria-label="Resize width. Use arrow keys to resize."
        onPointerDown={start('east')}
        onKeyDown={key('east')}
      />
      <button
        type="button"
        className={`${styles.handle} ${styles.south}`}
        style={{ left: frame.left, top: bottom - 4, width: shown.width * scale }}
        aria-label="Resize height. Use arrow keys to resize."
        onPointerDown={start('south')}
        onKeyDown={key('south')}
      />
      <button
        type="button"
        className={`${styles.handle} ${styles.corner}`}
        style={{ left: right - 6, top: bottom - 6 }}
        aria-label="Resize width and height. Use arrow keys to resize."
        onPointerDown={start('southeast')}
        onKeyDown={key('southeast')}
      />
      {drag ? (
        <div className={styles.dragSize} style={{ left: right + 6, top: bottom + 6 }}>
          {drag.width} × {drag.height}
        </div>
      ) : null}
    </>
  )
}
