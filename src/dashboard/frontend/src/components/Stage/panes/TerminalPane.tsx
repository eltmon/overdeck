import { XTerminal } from '../../XTerminal'
import { OpenConversationButton } from '../../XTerminalStatusBanner'
import { writeView } from '../../../lib/sessionPanelView'
import type { PaneWrapperProps } from '../types'
import styles from '../stage.module.css'

/** Names of agents that have a conversation to open instead of a terminal that is gone (PAN-7454). */
const AGENT_NAME = /^(?:agent|planning|strike)-(?:([a-z]+-\d+)(?=$|-))?/

function openConversation(ctx: PaneWrapperProps['ctx'], agentId: string) {
  // The agent's panel reopens its last view, which may be this same dead terminal.
  writeView(agentId, 'conversation')
  const issueId = AGENT_NAME.exec(agentId)?.[1]?.toUpperCase()
  ctx.openPane({ paneType: 'agent', label: 'Agent', agentId, ...(issueId ? { issueId } : {}) })
}

/**
 * TerminalPane — paneType='terminal' (PAN-1549). Mounts the existing XTerminal
 * bound to the pane's tmux session (`terminalId`). Reused as-is: unmounting the
 * pane does NOT kill the tmux session — the server keeps it alive (terminal
 * lifecycle rules), so re-opening reattaches to the same session.
 */
export function TerminalPane({ pane, ctx }: PaneWrapperProps) {
  const name = pane.terminalId
  if (!name) {
    return <div className={styles.placeholder}>No terminal session attached.</div>
  }
  return (
    <div className={styles.terminalPane}>
      <XTerminal
        sessionName={name}
        wayOut={AGENT_NAME.test(name)
          ? <OpenConversationButton onClick={() => openConversation(ctx, name)} />
          : undefined}
      />
    </div>
  )
}
