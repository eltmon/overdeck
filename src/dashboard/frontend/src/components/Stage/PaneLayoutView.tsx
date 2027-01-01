import { useCallback, useRef, useState, type ReactNode } from 'react'
import { ExternalLink, Maximize2, X } from 'lucide-react'
import type { WorkspacePane } from '../../lib/panesStore'
import type { PaneLayout, SplitPath } from '../../lib/paneLayout'
import { RESIZE_HANDLE_FOCUS, resizeHandleProps } from '../shared/resizeHandle'
import styles from './stage.module.css'
import { CONVERSATION_DRAG_TYPE } from './conversationDragStore'

/** Where a dragged tab would land relative to a pane region. */
export type DropZone = 'left' | 'right' | 'top' | 'bottom' | 'center'

export interface PaneLayoutViewProps {
  node: PaneLayout
  /** Path from the root to this node (for ratio updates). */
  path: SplitPath
  /** Resolve a leaf's paneId → its pane (for label + content). */
  panesById: Map<string, WorkspacePane>
  renderPaneContent: (pane: WorkspacePane) => ReactNode
  /** The focused leaf — its header is highlighted. */
  focusedPaneId: string | null
  /** Render per-leaf headers (label + close). Off when there's a single pane. */
  showHeaders: boolean
  /** The pane currently being dragged from the tab bar, or null. Enables drop zones. */
  draggingPaneId: string | null
  onFocus: (paneId: string) => void
  onCloseLeaf: (paneId: string) => void
  onRatioChange: (path: SplitPath, ratio: number) => void
  onDropTab: (targetPaneId: string, draggedPaneId: string, zone: DropZone) => void
  /** PAN-5343 H-D19: the split header's ⤢ button — show only this pane; the others stay as tabs. */
  onMakeOnly?: (paneId: string) => void
  /** PAN-5343 H-D8: a conversation row this deck accepts is being dragged. Enables drop zones. */
  draggingConversation?: boolean
  /** PAN-5343 H-D8: a conversation row was dropped on a leaf. */
  onDropConversation?: (targetPaneId: string, name: string, zone: DropZone) => void
  /** PAN-5343 H-D9: rendered before each split header's label (the All deck's project marks). */
  renderHeaderPrefix?: (pane: WorkspacePane) => ReactNode
  /** PAN-6387: open this pane in its own OS window. */
  onPopOut?: (paneId: string) => void
  /** PAN-6387: whether a pane can open in its own window; the button shows only when true. */
  canPopOut?: (pane: WorkspacePane) => boolean
}

/** Pick the drop zone from the pointer position within a region. */
function zoneFromPointer(rect: DOMRect, clientX: number, clientY: number): DropZone {
  const fx = (clientX - rect.left) / rect.width
  const fy = (clientY - rect.top) / rect.height
  const dist: Record<Exclude<DropZone, 'center'>, number> = { left: fx, right: 1 - fx, top: fy, bottom: 1 - fy }
  let nearest: Exclude<DropZone, 'center'> = 'left'
  for (const k of Object.keys(dist) as Array<Exclude<DropZone, 'center'>>) {
    if (dist[k] < dist[nearest]) nearest = k
  }
  // Pointer well inside the region → drop into the center (replace/move here).
  return dist[nearest] > 0.3 ? 'center' : nearest
}

/** Absolute style for the highlight covering the half a drop would occupy. */
function zoneStyle(zone: DropZone): React.CSSProperties {
  switch (zone) {
    case 'left':
      return { left: 0, top: 0, width: '50%', height: '100%' }
    case 'right':
      return { left: '50%', top: 0, width: '50%', height: '100%' }
    case 'top':
      return { left: 0, top: 0, width: '100%', height: '50%' }
    case 'bottom':
      return { left: 0, top: '50%', width: '100%', height: '50%' }
    case 'center':
      return { inset: 0 }
  }
}

/**
 * Recursively renders a {@link PaneLayout} tree. Leaves show pane content (with
 * a focus header when the deck is split); splits lay their two children out
 * along the split direction with a draggable divider between them. While a tab
 * is being dragged, each leaf shows edge drop zones for split-by-drag.
 */
export function PaneLayoutView(props: PaneLayoutViewProps) {
  const { node, path, panesById, renderPaneContent, focusedPaneId, showHeaders, draggingPaneId, onFocus, onCloseLeaf, onRatioChange, onDropTab, onMakeOnly, draggingConversation, onDropConversation, renderHeaderPrefix, onPopOut, canPopOut } = props
  const containerRef = useRef<HTMLDivElement>(null)
  const [hoverZone, setHoverZone] = useState<DropZone | null>(null)

  const onDividerDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      const el = containerRef.current
      if (!el || node.kind !== 'split') return
      const rect = el.getBoundingClientRect()
      const vertical = node.dir === 'col'
      const onMove = (ev: MouseEvent) => {
        const r = vertical ? (ev.clientY - rect.top) / rect.height : (ev.clientX - rect.left) / rect.width
        onRatioChange(path, r)
      }
      const onUp = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        document.body.style.cursor = ''
      }
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
      document.body.style.cursor = vertical ? 'row-resize' : 'col-resize'
    },
    [node, path, onRatioChange],
  )

  if (node.kind === 'leaf') {
    const pane = panesById.get(node.paneId)
    const focused = focusedPaneId === node.paneId
    const paneId = node.paneId
    return (
      <div
        className={styles.splitPanel}
        style={{ flex: '1 1 0', minWidth: 0, minHeight: 0 }}
        onMouseDownCapture={(event) => {
          if (!(event.target as Element).closest('[data-pane-close]')) onFocus(paneId)
        }}
        // Keyboard focus activates the pane too, so a Tab-then-Enter on a
        // pane's control (e.g. the conversation header's Changes) acts on
        // that pane, as a click would (PAN-5291).
        onFocusCapture={(event) => {
          if (focusedPaneId !== paneId && !(event.target as Element).closest('[data-pane-close]')) onFocus(paneId)
        }}
      >
        {showHeaders && (
          <div className={`${styles.splitHeader} ${focused ? styles.splitHeaderFocused : ''}`}>
            {pane && renderHeaderPrefix?.(pane)}
            <span className={styles.splitHeaderLabel}>{pane?.label ?? 'Pane'}</span>
            {onPopOut && pane && canPopOut?.(pane) && (
              <button
                type="button"
                className={styles.splitHeaderClose}
                onClick={(e) => { e.stopPropagation(); onPopOut(paneId) }}
                title="Open in new window"
                aria-label="Open in new window"
              >
                <ExternalLink size={13} />
              </button>
            )}
            {onMakeOnly && (
              <button
                type="button"
                className={styles.splitHeaderClose}
                onClick={(e) => { e.stopPropagation(); onMakeOnly(paneId) }}
                title="Make this the only pane"
                aria-label="Make this the only pane"
              >
                <Maximize2 size={13} />
              </button>
            )}
            <button
              type="button"
              className={styles.splitHeaderClose}
              onClick={(e) => { e.stopPropagation(); onCloseLeaf(paneId) }}
              title="Close pane"
              aria-label="Close pane"
              data-pane-close
            >
              <X size={13} />
            </button>
          </div>
        )}
        <div className={styles.pane} style={{ position: 'relative' }} data-pane-id={paneId}>
          {pane ? renderPaneContent(pane) : null}
          {(draggingPaneId || draggingConversation) && (
            <div
              className={styles.dropOverlay}
              data-testid="pane-drop-overlay"
              onDragOver={(e) => {
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                setHoverZone(zoneFromPointer(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY))
              }}
              onDragLeave={(e) => {
                // Ignore leaves into child nodes (the indicator div).
                if (e.currentTarget.contains(e.relatedTarget as Node)) return
                setHoverZone(null)
              }}
              onDrop={(e) => {
                e.preventDefault()
                const zone = hoverZone ?? zoneFromPointer(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)
                setHoverZone(null)
                const conversationName = e.dataTransfer.getData(CONVERSATION_DRAG_TYPE)
                if (conversationName && onDropConversation) {
                  onDropConversation(paneId, conversationName, zone)
                  return
                }
                const dragged = e.dataTransfer.getData('application/x-pane-id') || draggingPaneId
                if (dragged) onDropTab(paneId, dragged, zone)
              }}
            >
              {hoverZone && <div className={styles.dropIndicator} style={zoneStyle(hoverZone)} />}
            </div>
          )}
        </div>
      </div>
    )
  }

  const vertical = node.dir === 'col'
  return (
    <div
      ref={containerRef}
      className={styles.layoutSplit}
      style={{ flexDirection: vertical ? 'column' : 'row' }}
    >
      <div className={styles.splitPanel} style={{ flexGrow: node.ratio, flexBasis: 0 }}>
        <PaneLayoutView {...props} node={node.a} path={[...path, 'a']} />
      </div>
      <div
        {...resizeHandleProps({
          label: 'Resize panes', orientation: vertical ? 'horizontal' : 'vertical',
          grow: vertical ? 'ArrowDown' : 'ArrowRight', step: 5,
          value: node.ratio * 100, min: 15, max: 85, // percent; `updateRatio` has the same ends
          onResize: (next) => onRatioChange(path, next / 100),
        })}
        className={`${styles.splitDivider} ${vertical ? styles.splitDividerVertical : ''} ${RESIZE_HANDLE_FOCUS}`}
        onMouseDown={onDividerDown}
        title="Drag to resize"
      />
      <div className={styles.splitPanel} style={{ flexGrow: 1 - node.ratio, flexBasis: 0 }}>
        <PaneLayoutView {...props} node={node.b} path={[...path, 'b']} />
      </div>
    </div>
  )
}
