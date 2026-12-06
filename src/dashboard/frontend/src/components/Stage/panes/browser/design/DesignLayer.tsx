/**
 * Design Mode's layer over the stream (PAN-6040, PRD §5.6). Mounted in BrowserStreamView's
 * `overlay` while Design Mode is on; every floating Design Mode component renders here (the
 * palette and hint now; the note editor, style panel, notes tray, pins and Draw arrive with
 * WI-17b to WI-22). Alt held fades the floating UI so the element under it can be picked.
 */
import styles from './DesignMode.module.css'
import { DesignPalette } from './DesignPalette'
import type { DesignMode } from './useDesignMode'

export function DesignLayer({ design }: { readonly design: DesignMode }) {
  if (!design.on) return null
  return (
    <div className={`${styles.layer} ${design.seeThrough ? styles.seeThrough : ''}`} data-testid="design-layer">
      <DesignPalette design={design} />
    </div>
  )
}
