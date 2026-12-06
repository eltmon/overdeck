/**
 * Design Mode's floating palette (PAN-6040, SPEC design.palette, state 23, FR-1, FR-15). Select V,
 * Grab G, Region R, Draw D, Erase E, Style, "Notes (n)" and "Done Esc", top-center over the page,
 * draggable by its grip. Under 640 px of pane width Region, Draw and Erase fold into ⋯ (a container
 * query in DesignMode.module.css). On a page Design Mode cannot use, the reason shows in its place.
 */
import type { BrowserDesignTool } from '@overdeck/contracts'
import { BoxSelect, Camera, Copy, Ellipsis, Eraser, GripVertical, Hand, MousePointer2, Paintbrush, Pen, StickyNote } from 'lucide-react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { useState } from 'react'

import styles from './DesignMode.module.css'
import type { DesignMode } from './useDesignMode'

/** The hint line under the page for each tool (SPEC 23, PRD §5.6). */
export const DESIGN_HINTS: Partial<Record<BrowserDesignTool, string>> = {
  select: 'Click an element to add a note. Shift-click selects more than one.',
  region: 'Drag a rectangle; every element inside it is selected.',
  grab: 'Click another element to grab it instead.',
}

interface ToolSpec {
  readonly tool: BrowserDesignTool
  readonly label: string
  readonly key: string
  readonly icon: ReactNode
}

const PRIMARY: readonly ToolSpec[] = [
  { tool: 'select', label: 'Select', key: 'V', icon: <MousePointer2 size={14} aria-hidden="true" /> },
  { tool: 'grab', label: 'Grab', key: 'G', icon: <Hand size={14} aria-hidden="true" /> },
]

const FOLDED: readonly ToolSpec[] = [
  { tool: 'region', label: 'Region', key: 'R', icon: <BoxSelect size={14} aria-hidden="true" /> },
  { tool: 'draw', label: 'Draw', key: 'D', icon: <Pen size={14} aria-hidden="true" /> },
  { tool: 'erase', label: 'Erase', key: 'E', icon: <Eraser size={14} aria-hidden="true" /> },
]

function ToolButton({ spec, active, onPick }: { readonly spec: ToolSpec; readonly active: boolean; readonly onPick: () => void }) {
  return (
    <button type="button" className={styles.tool} aria-pressed={active} title={`${spec.label} (${spec.key})`} onClick={onPick}>
      {spec.icon}
      <span>{spec.label}</span>
      <span className={styles.keycap}>{spec.key}</span>
    </button>
  )
}

export function DesignPalette({ design }: { readonly design: DesignMode }) {
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [drag, setDrag] = useState<{ readonly pointerId: number; readonly startX: number; readonly startY: number; readonly from: { x: number; y: number } } | null>(null)
  const unsupported = design.state?.unsupported ?? null
  const position = { transform: `translate(${offset.x}px, ${offset.y}px)` }

  if (unsupported) {
    return (
      <div className={`${styles.palette} ${styles.unsupported}`} role="status" style={position}>
        <span>{unsupported.message}</span>
        <button type="button" className={styles.tool} onClick={design.stop}>
          Done <span className={styles.keycap}>Esc</span>
        </button>
      </div>
    )
  }

  const onGripDown = (event: ReactPointerEvent<HTMLSpanElement>) => {
    event.currentTarget.setPointerCapture?.(event.pointerId)
    setDrag({ pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, from: offset })
  }
  const onGripMove = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (!drag || drag.pointerId !== event.pointerId) return
    setOffset({ x: drag.from.x + event.clientX - drag.startX, y: drag.from.y + event.clientY - drag.startY })
  }
  const pick = (tool: BrowserDesignTool) => () => design.setTool(tool)
  const hint = DESIGN_HINTS[design.tool]
  const held = design.tool === 'grab' ? (design.state?.held ?? null) : null

  return (
    <>
      <div className={styles.palette} role="toolbar" aria-label="Design Mode" style={position}>
        <span
          className={styles.grip}
          title="Drag to move"
          onPointerDown={onGripDown}
          onPointerMove={onGripMove}
          onPointerUp={() => setDrag(null)}
          onPointerCancel={() => setDrag(null)}
        >
          <GripVertical size={14} aria-hidden="true" />
        </span>
        {PRIMARY.map((spec) => (
          <ToolButton key={spec.tool} spec={spec} active={design.tool === spec.tool} onPick={pick(spec.tool)} />
        ))}
        <span className={styles.folded}>
          {FOLDED.map((spec) => (
            <ToolButton key={spec.tool} spec={spec} active={design.tool === spec.tool} onPick={pick(spec.tool)} />
          ))}
        </span>
        <details className={styles.more}>
          <summary className={styles.tool} aria-label="More tools">
            <Ellipsis size={14} aria-hidden="true" />
          </summary>
          <div className={styles.moreMenu} role="menu">
            {FOLDED.map((spec) => (
              <ToolButton key={spec.tool} spec={spec} active={design.tool === spec.tool} onPick={pick(spec.tool)} />
            ))}
          </div>
        </details>
        <button
          type="button"
          className={styles.tool}
          aria-pressed={design.panels.includes('style')}
          onClick={() => design.togglePanel('style')}
        >
          <Paintbrush size={14} aria-hidden="true" />
          <span>Style</span>
        </button>
        <span className={styles.sep} aria-hidden="true" />
        <button
          type="button"
          className={styles.tool}
          aria-pressed={design.panels.includes('tray')}
          title="Notes tray"
          onClick={() => design.togglePanel('tray')}
        >
          <StickyNote size={14} aria-hidden="true" />
          <span>Notes ({design.notes.length})</span>
        </button>
        <button type="button" className={styles.tool} title="Leave Design Mode (Esc)" onClick={design.stop}>
          <span>Done</span>
          <span className={styles.keycap}>Esc</span>
        </button>
      </div>
      {held ? (
        // SPEC 29: the held pick hangs under the palette as its second row.
        <div className={styles.held} role="group" aria-label="Held pick" style={position}>
          <Hand size={13} aria-hidden="true" />
          <span className={styles.mono}>{held.label}</span>
          <button type="button" className={styles.tool} onClick={() => design.copyContext([held.id])}>
            <Copy size={12} aria-hidden="true" />
            Copy
          </button>
          <button type="button" className={styles.tool} onClick={() => design.copyScreenshot([held.id])}>
            <Camera size={12} aria-hidden="true" />
            Screenshot
          </button>
        </div>
      ) : null}
      {hint ? (
        <div className={styles.hint} role="note">
          {hint}
        </div>
      ) : null}
    </>
  )
}
