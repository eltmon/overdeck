/**
 * The body of a pane window whose tab needs the deck's data: Home, issue and
 * pipeline agent tabs (PAN-6404 D2). It mounts the live session tree itself
 * (DeckDataHost), computes the tab's props from the same queries and stores
 * the Command Deck uses, and sends every action that would change the deck or
 * navigate the dashboard to the dashboard window (D1): Stage calls through
 * `remoteStageApi`, links through the path forwarder, and the plan dialog and
 * plan viewer through their own messages. It never writes `pan-panes:<deckKey>`
 * (NFR-2) and needs no DeckNavigationProvider (D3).
 */
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { newConversationProjectKey } from '../../../lib/lastProject'
import type { WorkspacePane } from '../../../lib/panesStore'
import { useDashboardStore } from '../../../lib/store'
import { useAgentSetInvalidation } from '../../../lib/useAgentSetInvalidation'
import type { Issue } from '../../../types'
import type { ViewMode } from '../../chat/ConversationPanel'
import { agentIdsByIssueKey, issueTitlesByKey } from '../../CommandDeck/agentIdsByIssueKey'
import { NO_PROJECT_KEY, NO_PROJECT_LABEL } from '../../CommandDeck/projectsData'
import { DeckDataHost } from '../../frame/deck/DeckDataHost'
import { postNewConversation, type NewConversationRequest } from '../../frame/deck/postNewConversation'
import { harnessForAgent } from '../../frame/deck/useCreateConversation'
import { useDeckProjects } from '../../frame/deck/useDeckProjects'
import { useIssueCosts } from '../../frame/deck/useIssueCosts'
import { useDeckDialogs } from '../../frame/deck/useIssueSessionActions'
import { useProjectScope } from '../../frame/deck/useProjectScope'
import { fetchConversations } from '../../../lib/conversationListFetch'
import { usePageStatusPolling } from '../../../lib/pageStatusPush'
import { wikiPaneSpec } from '../../wiki/openWikiPane'
import { IssueOverview } from '../IssueOverview'
import { AgentPane } from '../panes/AgentPane'
import { ProjectHome } from '../ProjectHome'
import type { StageApi, StageContext } from '../types'
import type { PaneWindowMessage } from './messages'
import { installPathForwarder } from './pathForwarder'
import { remoteStageApi } from './remoteStageApi'

type Post = (message: PaneWindowMessage) => void
type CreateResult = { name: string } | { error: string }

export interface PaneWindowDeckBodyProps {
  pane: WorkspacePane
  /** The dashboard deck the tab belongs to (not the window's private popout deck). */
  deckKey: string
  ctx: StageContext
  post: Post
}

interface Target {
  queryClient: QueryClient
  deckKey: string
  paneId: string
  post: Post
}

/** Create a conversation in the deck's project and let the dashboard open it (useCreateConversation's steps, D1). */
async function createIn(
  { queryClient, deckKey, paneId, post }: Target,
  request: { agentId?: string; message?: string; viewMode?: ViewMode; extras?: NewConversationRequest['extras'] },
): Promise<CreateResult> {
  try {
    const conv = await postNewConversation(queryClient, {
      projectKey: newConversationProjectKey(deckKey),
      // No agent: the default harness applies, as the dashboard's New conversation does.
      harnessOverride: request.agentId === undefined ? undefined : harnessForAgent(request.agentId),
      message: request.message,
      extras: request.extras,
    })
    post({
      kind: 'created-conversation',
      deckKey,
      paneId,
      name: conv.name,
      routeKey: String(conv.id),
      label: conv.title ?? 'Agent',
      viewMode: request.viewMode,
    })
    void queryClient.invalidateQueries({ queryKey: ['conversations'] })
    return { name: conv.name }
  } catch (error) {
    const text = error instanceof Error ? error.message : 'Failed to create conversation'
    toast.error(text)
    return { error: text }
  }
}

function useConversations() {
  const { data = [] } = useQuery({ queryKey: ['conversations'], queryFn: fetchConversations, ...usePageStatusPolling('conversations', 10_000) })
  return data
}

function HomeBody({ target, api }: { target: Target; api: StageApi }) {
  const { deckKey, paneId, post } = target
  const conversations = useConversations()
  const { projectConvs, visibleFeatures, selectedProjectData, selectedRegisteredProject, sessionTreesLoaded } = useProjectScope(deckKey, conversations)
  const { issueCosts, issueCostDetails } = useIssueCosts()
  return (
    <ProjectHome
      projectName={deckKey === NO_PROJECT_KEY ? NO_PROJECT_LABEL : deckKey}
      projectKey={selectedRegisteredProject?.key}
      conversations={projectConvs}
      onNewConversation={(_projectKey, message, extras) => createIn(target, { message, extras })}
      features={visibleFeatures}
      issueCosts={issueCosts}
      issueCostDetails={issueCostDetails}
      onSelectFeature={(feature) => post({ kind: 'select-feature', deckKey, paneId, issueId: feature.issueId })}
      onOpenPipelineIssue={(issueId) => post({ kind: 'issue-drawer', deckKey, paneId, issueId })}
      onOpenNeedsYou={(item) => post({ kind: 'needs-you', deckKey, paneId, key: item.key })}
      onOpenWiki={(wiki) => api.openPane(wikiPaneSpec(wiki))}
      agentDataPending={!sessionTreesLoaded}
      scan={selectedProjectData?.scan}
      keptAt={selectedProjectData?.keptAt}
      nextTryAt={selectedProjectData?.nextTryAt}
      api={api}
    />
  )
}

/** An issue tab: the cockpit, with the title and agent the Command Deck's resolveIssue reads (fact 8). */
function IssueBody({ target, api, issueId }: { target: Target; api: StageApi; issueId: string }) {
  const conversations = useConversations()
  const agentIdByIssue = useDashboardStore(useShallow((s) => agentIdsByIssueKey(s.agentsById)))
  const issueTitles = useDashboardStore(useShallow((s) => issueTitlesByKey(s.issuesRaw as Issue[])))
  const key = issueId.toLowerCase()
  return (
    <IssueOverview
      issueId={issueId}
      title={issueTitles[key] || issueTitles[issueId] || issueId}
      projectName={target.deckKey}
      agentId={agentIdByIssue[key]}
      conversations={conversations}
      onCreateConversation={(agentId, message, viewMode) => createIn(target, { agentId, message, viewMode })}
      api={api}
    />
  )
}

/** A pipeline agent tab: its session from the live session tree, as the Command Deck's resolveSession finds it. */
function AgentBody({ pane, ctx }: { pane: WorkspacePane; ctx: StageContext }) {
  const { projectsWithSessions } = useDeckProjects()
  const session = projectsWithSessions
    .flatMap((p) => p.features)
    .flatMap((f) => f.sessions ?? [])
    .find((s) => s.sessionId === pane.agentId)
  return <AgentPane pane={pane} ctx={{ ...ctx, resolveAgentPane: () => (session ? { session } : undefined) }} />
}

export function PaneWindowDeckBody({ pane, deckKey, ctx, post }: PaneWindowDeckBodyProps) {
  const queryClient = useQueryClient()
  // PAN-2893: agent spawn/stop events refetch the session tree, as on the Command Deck.
  useAgentSetInvalidation(queryClient)
  const paneId = pane.paneId
  const target: Target = { queryClient, deckKey, paneId, post }
  const api = remoteStageApi(deckKey, paneId, post)

  // Dashboard links act in the dashboard window (D13).
  useEffect(() => installPathForwarder((path) => post({ kind: 'open-path', deckKey, paneId, path })), [deckKey, paneId, post])

  // The plan dialog and the plan viewer open in the dashboard window, which mounts their hosts.
  useEffect(
    () =>
      useDeckDialogs.subscribe((state) => {
        if (!state.planDialogIssue) return
        post({ kind: 'plan-dialog', deckKey, paneId, issue: state.planDialogIssue })
        useDeckDialogs.getState().setPlanDialogIssue(null)
      }),
    [deckKey, paneId, post],
  )
  useEffect(
    () =>
      useDashboardStore.subscribe((state) => {
        const issueId = state.xbriefViewerIssueId
        if (!issueId) return
        post({ kind: 'xbrief', deckKey, paneId, issueId })
        useDashboardStore.getState().closeXbriefViewer()
      }),
    [deckKey, paneId, post],
  )

  return (
    <>
      <DeckDataHost />
      {pane.paneType === 'home' && <HomeBody target={target} api={api} />}
      {pane.paneType === 'issue' && <IssueBody target={target} api={api} issueId={pane.issueId ?? ''} />}
      {pane.paneType === 'agent' && <AgentBody pane={pane} ctx={ctx} />}
    </>
  )
}
