/**
 * Design Mode's layer over the stream (PAN-6040, PRD §5.6). Mounted in BrowserStreamView's
 * `overlay` while Design Mode is on; every floating Design Mode component renders here. With
 * Select or Erase the note editor opens beside a selection; with Region the Region bar shows
 * first and "Add a note" opens the editor (FR-3, FR-5). Alt held fades the floating UI so the
 * element under it can be picked.
 */
import type { BrowserDesignRect } from '@overdeck/contracts'
import { useState } from 'react'

import type { StreamBox } from '../BrowserStreamView'
import styles from './DesignMode.module.css'
import { DesignPalette } from './DesignPalette'
import { GrabMenu } from './GrabMenu'
import { MarkupEditor } from './MarkupEditor'
import { NoteEditor } from './NoteEditor'
import { NotePins } from './NotePins'
import { NotesTray } from './NotesTray'
import { RegionBar } from './RegionBar'
import type { DesignMode } from './useDesignMode'

/** Maps a page box (viewport CSS px) to pane coordinates; null while the stream has no frame. */
export type PageBoxToLocal = (box: BrowserDesignRect) => StreamBox | null

function unionOf(rects: readonly BrowserDesignRect[]): BrowserDesignRect | null {
  if (rects.length === 0) return null
  const left = Math.min(...rects.map((rect) => rect.x))
  const top = Math.min(...rects.map((rect) => rect.y))
  const right = Math.max(...rects.map((rect) => rect.x + rect.width))
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height))
  return { x: left, y: top, width: right - left, height: bottom - top }
}

export function DesignLayer({
  design,
  toLocal,
  viewport,
}: {
  readonly design: DesignMode
  readonly toLocal: PageBoxToLocal
  /** The page viewport (CSS px); Draw's frozen frame covers its box on the stream. */
  readonly viewport: { readonly width: number; readonly height: number } | null
}) {
  const [regionEditor, setRegionEditor] = useState(false)
  if (!design.on) return null
  const state = design.state
  const elements = state?.selection.length ?? 0
  const regions = state?.regions.length ?? 0
  const hasTargets = !state?.unsupported && elements + regions > 0
  // The next Region selection starts with the bar again.
  if (regionEditor && !hasTargets) setRegionEditor(false)
  const union = state ? unionOf([...state.selection.map((target) => target.rect), ...state.regions.map((region) => region.rect)]) : null
  const anchor = union ? toLocal(union) : null
  const drawing = design.tool === 'draw' && !state?.unsupported
  const frame = drawing && viewport ? toLocal({ x: 0, y: 0, width: viewport.width, height: viewport.height }) : null
  const byRegion = design.tool === 'region'
  const showEditor = hasTargets && (design.tool === 'select' || design.tool === 'erase' || (byRegion && regionEditor))
  const showRegionBar = hasTargets && byRegion && !regionEditor

  return (
    <div className={`${styles.layer} ${design.seeThrough ? styles.seeThrough : ''}`} data-testid="design-layer">
      <NotePins design={design} toLocal={toLocal} />
      <DesignPalette design={design} />
      {showRegionBar ? (
        <RegionBar elements={elements} regions={regions} anchor={anchor} onAddNote={() => setRegionEditor(true)} onClear={design.clear} />
      ) : null}
      {showEditor ? <NoteEditor design={design} anchor={anchor} /> : null}
      {drawing ? <MarkupEditor design={design} frame={frame} /> : null}
      {design.panels.includes('tray') ? <NotesTray design={design} /> : null}
      <GrabMenu design={design} toLocal={toLocal} />
    </div>
  )
}
