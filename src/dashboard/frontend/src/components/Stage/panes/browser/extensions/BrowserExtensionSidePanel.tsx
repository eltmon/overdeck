/**
 * The side-panel dock (PAN-6048 §6, D-15): on the pane's right, a header with the extension's name
 * and `Close side panel` (Lucide `X`, sends `extensionSidePanel { open: false }`), the panel's
 * stream, and a drag handle on its left edge that resizes it between 280 and 640 px (`resize`).
 */
import { BROWSER_EXTENSION_LIMITS } from '@overdeck/contracts'
import { X } from 'lucide-react'
import { useRef, type HTMLAttributes, type PointerEvent } from 'react'

import { RESIZE_HANDLE_FOCUS, resizeHandleProps } from '../../../../shared/resizeHandle'
import { useBrowserChromeContext } from '../browserChromeContext'
import paneStyles from '../BrowserPane.module.css'
import styles from './BrowserExtensions.module.css'
import { useExtensionSurface } from './useExtensionSurface'

export const clampSidePanelWidth = (width: number) =>
  Math.round(Math.min(BROWSER_EXTENSION_LIMITS.sidePanelMax, Math.max(BROWSER_EXTENSION_LIMITS.sidePanelMin, width)))

export function BrowserExtensionSidePanel() {
  const { extensionSurfaces, tabId, send } = useBrowserChromeContext()
  const surface = extensionSurfaces.sidePanel
  if (surface === null) return null
  return <SidePanelDock key={surface.surfaceId} tabId={tabId} surface={surface} onClose={() => send({ type: 'extensionSidePanel', extensionId: surface.extensionId, open: false })} />
}

function SidePanelHandle({ width, onResize, ...pointer }: {
  readonly width: number
  readonly onResize: (next: number) => void
} & Pick<HTMLAttributes<HTMLDivElement>, 'onPointerDown' | 'onPointerMove' | 'onPointerUp'>) {
  return (
    <div
      {...resizeHandleProps({
        label: 'Resize side panel', orientation: 'vertical', grow: 'ArrowLeft', step: 16,
        value: width, min: BROWSER_EXTENSION_LIMITS.sidePanelMin, max: BROWSER_EXTENSION_LIMITS.sidePanelMax,
        measure: (handle) => handle.parentElement?.getBoundingClientRect().width ?? 0,
        onResize,
      })}
      className={`${styles.sidePanelHandle} ${RESIZE_HANDLE_FOCUS}`}
      {...pointer}
    />
  )
}

function SidePanelDock({
  tabId,
  surface,
  onClose,
}: {
  readonly tabId: string | null
  readonly surface: NonNullable<ReturnType<typeof useBrowserChromeContext>['extensionSurfaces']['sidePanel']>
  readonly onClose: () => void
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stream = useExtensionSurface(tabId, surface, canvasRef, true)
  const dockRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ readonly startX: number; readonly startWidth: number } | null>(null)
  const width = clampSidePanelWidth(stream.size.width)
  const bodyHeight = () => canvasRef.current?.parentElement?.clientHeight || stream.size.height

  const onHandleDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragRef.current = { startX: event.clientX, startWidth: width }
  }
  const onHandleMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || !dockRef.current) return
    dockRef.current.style.width = `${clampSidePanelWidth(drag.startWidth + drag.startX - event.clientX)}px`
  }
  const onHandleUp = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    stream.send({ type: 'resize', width: clampSidePanelWidth(drag.startWidth + drag.startX - event.clientX), height: Math.round(bodyHeight()) })
  }

  // As in a drag, the box moves at once, so the next key press starts from the new width.
  const resizeTo = (next: number) => {
    if (dockRef.current) dockRef.current.style.width = `${next}px`
    stream.send({ type: 'resize', width: next, height: Math.round(bodyHeight()) })
  }

  return (
    <aside ref={dockRef} className={styles.sidePanel} style={{ width }} aria-label={`${surface.name} side panel`}>
      <SidePanelHandle
        width={width}
        onResize={resizeTo}
        onPointerDown={onHandleDown}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
      />
      <header className={styles.sidePanelHeader}>
        <span className={styles.sidePanelTitle}>{surface.name}</span>
        <button type="button" className={paneStyles.iconButton} aria-label="Close side panel" title="Close side panel" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      <div className={styles.sidePanelBody}>
        <canvas ref={canvasRef} className={styles.surfaceCanvas} tabIndex={0} aria-label={`${surface.name} side panel`} style={{ width: '100%' }} {...stream.input} />
      </div>
    </aside>
  )
}
