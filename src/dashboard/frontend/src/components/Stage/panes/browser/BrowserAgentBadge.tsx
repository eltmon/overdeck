/**
 * The agent driving a browser tab (PAN-6042 D-17, ORCA-23). Nothing when no agent is assigned.
 * Shown on the pane toolbar; P3's tab strip renders the same component per tab from the tab
 * snapshot's `agent` field.
 */
import type { BrowserTabAgent } from '@overdeck/contracts'

import styles from './BrowserAgentBadge.module.css'

export function BrowserAgentBadge({ agent }: { readonly agent: BrowserTabAgent | null | undefined }) {
  if (!agent) return null
  return (
    <span className={styles.badge} title={`${agent.label} is driving this tab`} data-browser-agent-badge>
      {agent.label}
    </span>
  )
}
