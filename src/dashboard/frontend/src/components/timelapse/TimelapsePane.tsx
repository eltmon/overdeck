/**
 * The timelapse Stage tab (PAN-6669): TimelapseView wired to the deck. Files
 * reveal in the Files dock and open in a code tab under the pane's explorer
 * root; issues open the issue view; a commit's conversation or agent session
 * opens as a tab in this deck (PRD D12).
 */
import { navigateToIssue } from '../AgentPillPopoverRow'
import { openConversationTab } from '../CommandDeck/openConversationTab'
import { useWorkDockStore } from '../dock/workDockStore'
import { openCodePane } from '../explorer/openCodePane'
import { openSessionPaneIn } from '../frame/deck/useIssueSessionActions'
import styles from '../Stage/stage.module.css'
import type { PaneWrapperProps } from '../Stage/types'
import { timelapseTargetOf } from './openTimelapsePane'
import { TimelapseView, type TimelapseActions } from './TimelapseView'

export function TimelapsePane({ pane, ctx }: PaneWrapperProps) {
  const target = timelapseTargetOf(pane)
  if (!target) {
    return <div className={styles.placeholder}>This timelapse tab has no target. Open it again from the project Home.</div>
  }
  const deckKey = ctx.workspaceId
  const rootId = pane.timelapseRootId ?? (target.kind === 'project' ? `project:${target.projectKey}` : `workspace:${target.workspaceId}`)
  const actions: TimelapseActions = {
    revealFile: (path) => useWorkDockStore.getState().openDock(deckKey, { tab: 'files', reveal: { rootId, path } }),
    openFile: (path) => {
      openCodePane(deckKey, { rootId, path })
    },
    openIssue: (issueId) => navigateToIssue(issueId),
    openConversation: (name) => openConversationTab(deckKey, name, name),
    // The deck's session tree keys an agent's pane by the agent id, not by a harness session id.
    openAgentSession: (_sessionId, issueId, agentId) => openSessionPaneIn(deckKey, agentId, issueId, agentId),
  }
  // Clips and shares are named after this label (PAN-6708). A project tab is labelled just
  // "Timelapse", so name the project (the deck key is the project's name, else its key).
  const label = target.kind === 'project' ? `Timelapse · ${deckKey}` : pane.label
  return <TimelapseView target={target} actions={actions} label={label} />
}
