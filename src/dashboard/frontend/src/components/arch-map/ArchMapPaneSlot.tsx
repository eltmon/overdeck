/**
 * The Stage's entry to the architecture map tab (PAN-6725). The tab, and with
 * it reactflow, loads only when an architecture map tab first renders.
 */
import { lazy, Suspense } from 'react'
import styles from '../Stage/stage.module.css'
import type { PaneWrapperProps } from '../Stage/types'

const ArchMapPane = lazy(() => import('./ArchMapPane').then((m) => ({ default: m.ArchMapPane })))

export function ArchMapPaneSlot({ pane, ctx }: PaneWrapperProps) {
  return (
    <Suspense fallback={<div className={styles.placeholder}>Loading architecture map…</div>}>
      <ArchMapPane pane={pane} ctx={ctx} />
    </Suspense>
  )
}
