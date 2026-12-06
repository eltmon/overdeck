/**
 * The bar under a Region marquee (PAN-6040, SPEC design.region, state 26, FR-3): "N elements" (or
 * "1 region"), "Add a note" (opens the note editor) and "Clear" (drops the selection).
 */
import type { StreamBox } from '../BrowserStreamView'
import styles from './RegionBar.module.css'

export function regionSummary(elements: number, regions: number): string {
  if (elements > 0) return elements === 1 ? '1 element' : `${elements} elements`
  return regions === 1 ? '1 region' : `${regions} regions`
}

export interface RegionBarProps {
  readonly elements: number
  readonly regions: number
  /** The selection's union in pane coordinates; the bar sits under it. */
  readonly anchor: StreamBox | null
  readonly onAddNote: () => void
  readonly onClear: () => void
}

export function RegionBar({ elements, regions, anchor, onAddNote, onClear }: RegionBarProps) {
  const position = anchor ? { left: Math.max(8, anchor.left), top: anchor.top + anchor.height + 8 } : { left: 8, bottom: 48 }
  return (
    <div className={styles.bar} role="group" aria-label="Region" style={position}>
      <span className={styles.summary}>{regionSummary(elements, regions)}</span>
      <button type="button" className={styles.button} onClick={onAddNote}>
        Add a note
      </button>
      <button type="button" className={styles.ghost} onClick={onClear}>
        Clear
      </button>
    </div>
  )
}
