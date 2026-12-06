// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/components/preview/AgentBrowserCursor.tsx @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6, T3-35, design state 13): the agent's pointer over
// the streamed tab, so a person sees where the agent is about to click. Port of t3code's
// `AgentCursorMark`. Adaptations: the position is already mapped to the stream's local px by
// BrowserStreamView (from the `pointer` output), the arrow carries the agent's label, and the
// styling is a CSS module in Overdeck's --info blue (Broadsheet rules: no pill, no Inter).
import { MousePointer2 } from 'lucide-react'
import { useEffect, useState } from 'react'

import styles from './AgentBrowserCursor.module.css'
import { agentBrowserCursorOpacity, CURSOR_ACTIVE_MS, type BrowserController } from './agentBrowserCursorLogic'

export interface AgentPointer {
  readonly phase: 'move' | 'click'
  readonly sequence: number
  /** Stream-local px. */
  readonly left: number
  readonly top: number
}

export function AgentBrowserCursor(props: {
  readonly pointer: AgentPointer | null
  readonly controller: BrowserController
  readonly label: string
}) {
  const { pointer, controller, label } = props
  const [inactiveSequence, setInactiveSequence] = useState<number | null>(null)
  const sequence = pointer?.sequence ?? null
  const active = sequence !== null && inactiveSequence !== sequence

  // A timer fades the cursor after each move or click.
  useEffect(() => {
    if (sequence === null) return
    const timeout = window.setTimeout(() => setInactiveSequence(sequence), CURSOR_ACTIVE_MS)
    return () => window.clearTimeout(timeout)
  }, [sequence])

  if (!pointer) return null
  return (
    <div
      className={styles.cursor}
      style={{ opacity: agentBrowserCursorOpacity(active, controller), transform: `translate3d(${pointer.left}px, ${pointer.top}px, 0)` }}
      aria-hidden="true"
      data-agent-browser-cursor
    >
      {pointer.phase === 'click' ? <span key={pointer.sequence} className={styles.ping} /> : null}
      <MousePointer2 className={styles.arrow} strokeWidth={2} />
      <span className={styles.label}>{label}</span>
    </div>
  )
}
