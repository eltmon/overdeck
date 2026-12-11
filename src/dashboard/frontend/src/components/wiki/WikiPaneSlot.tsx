/**
 * The Stage's entry to the wiki tab (PAN-6388). The wiki tab, and with it the
 * Markdown renderer, loads only when a wiki tab first renders. The key
 * remounts the tab when it is retargeted to another wiki.
 */
import { lazy, Suspense } from 'react'
import styles from '../Stage/stage.module.css'
import type { PaneWrapperProps } from '../Stage/types'

const WikiPane = lazy(() => import('./WikiPane').then((m) => ({ default: m.WikiPane })))

export function WikiPaneSlot({ pane, ctx }: PaneWrapperProps) {
  return (
    <Suspense fallback={<div className={styles.placeholder}>Loading wiki…</div>}>
      <WikiPane key={`${pane.wikiRootId}\u0000${pane.wikiBasePath ?? ''}`} pane={pane} ctx={ctx} />
    </Suspense>
  )
}
