/**
 * The Stage's entry to the timelapse tab (PAN-6669). The tab, and with it the
 * WebGL player, loads only when a timelapse tab first renders. The key
 * remounts the tab when it is retargeted.
 */
import { lazy, Suspense } from 'react'
import styles from '../Stage/stage.module.css'
import type { PaneWrapperProps } from '../Stage/types'

const TimelapsePane = lazy(() => import('./TimelapsePane').then((m) => ({ default: m.TimelapsePane })))

export function TimelapsePaneSlot({ pane, ctx }: PaneWrapperProps) {
  return (
    <Suspense fallback={<div className={styles.placeholder}>Loading timelapse…</div>}>
      <TimelapsePane key={`${pane.timelapseKind ?? ''}\u0000${pane.timelapseId ?? ''}`} pane={pane} ctx={ctx} />
    </Suspense>
  )
}
