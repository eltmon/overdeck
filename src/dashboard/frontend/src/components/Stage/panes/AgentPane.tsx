import { ConversationPanel, type ViewMode } from '../../chat/ConversationPanel'
import { SessionPanel } from '../../CommandDeck/SessionView/SessionPanel'
import { UnscopedConversationChip } from '../../CommandDeck/UnscopedConversationChip'
import { usePanesStore } from '../../../lib/panesStore'
import type { PaneWrapperProps } from '../types'
import styles from '../stage.module.css'
import { Loader2 } from 'lucide-react'
import { firstMessageText, useFirstMessageRecord } from '../../../lib/firstMessage'

/**
 * AgentPane — paneType='agent' (PAN-1549). Renders the existing components
 * unchanged: a session-backed pane uses SessionPanel (which owns its own
 * conversation/terminal/findings toggle), while a conversation-backed pane
 * uses ConversationPanel with a conversation/terminal toggle. The conversation
 * pane's viewMode is persisted onto the WorkspacePane via updatePane so it
 * survives switching away and back. Backing data is resolved by the Stage
 * mount point via `ctx.resolveAgentPane` (absent during build-then-swap).
 */
export function AgentPane({ pane, ctx }: PaneWrapperProps) {
  const updatePane = usePanesStore((s) => s.updatePane)
  // PAN-7143: a new conversation's first message, shown while the conversation is not in the list yet.
  const firstMessage = useFirstMessageRecord(pane.conversationId ?? '')
  const data = ctx.resolveAgentPane?.(pane)

  if (data?.session) {
    // SessionPanel owns its own view toggle + persistence; do not modify it.
    return <SessionPanel session={data.session} issueId={pane.issueId ?? ctx.workspaceId} />
  }

  if (data?.conversation) {
    const viewMode: ViewMode = pane.viewMode === 'terminal' ? 'terminal' : 'conversation'
    const panel = (
      <ConversationPanel
        conversation={data.conversation}
        viewMode={viewMode}
        hideComposer={data.readOnly}
        onViewModeChange={(mode) => updatePane(ctx.workspaceId, pane.paneId, { viewMode: mode })}
        targetMessageId={pane.targetMessageId}
        targetMessageIndex={pane.targetMessageIndex}
        targetMessageNonce={pane.targetMessageNonce}
        targetSubagentId={pane.targetSubagentId}
        onTargetMessageHandled={() => updatePane(ctx.workspaceId, pane.paneId, {
          targetMessageId: undefined,
          targetMessageIndex: undefined,
          targetMessageNonce: undefined,
          targetSubagentId: undefined,
        })}
      />
    )
    if (data.readOnly) return panel
    return (
      <div className="flex h-full min-h-0 flex-col">
        <UnscopedConversationChip conversation={data.conversation} />
        <div className="min-h-0 flex-1">{panel}</div>
      </div>
    )
  }

  if (pane.agentId || pane.conversationId || pane.isRunning) {
    return (
      <div className={styles.placeholder}>
        <div className={styles.placeholderTitle}>
          <Loader2 size={14} className="inline-block animate-spin align-[-2px] mr-1.5" />
          Starting...
        </div>
        <div className={styles.placeholderHint}>Waiting for the agent conversation to become available.</div>
        {firstMessage && (
          <div data-testid="agent-pane-first-message" className="mt-3 max-h-[50vh] max-w-[760px] overflow-y-auto whitespace-pre-wrap break-words text-left text-sm text-foreground">
            {firstMessageText(firstMessage)}
          </div>
        )}
      </div>
    )
  }

  return <div className={styles.placeholder}>Agent conversation unavailable.</div>
}
