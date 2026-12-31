import { useMemo, useRef } from 'react'
import type { WikiRef } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'
import type { Conversation } from '../CommandDeck/ConversationList'
import { fetchRegisteredProjects, type RegisteredProject } from '../CommandDeck/UnknownProjectState'
import { newConversationProjectKey } from '../../lib/lastProject'
import { useNeedsYouPush, useProjectNeedsYouGap } from '../../lib/needsYouPush'
import { gapAge, useProjectFreshness } from '../../lib/projectFreshness'
import { ProjectOverview, type IssueCostBreakdown } from '../CommandDeck/ProjectOverview'
import { isHomedElsewhere, useIssueHomes } from '../../lib/issueHomes'
import { issuePrefixOf } from '../backlog/list/useProjectBacklog'
import { bucketFeaturePhase, groupPipelineEntries, type BucketedFeature } from '../CommandDeck/pipeline-helpers'
import type { ProjectFeature } from '../CommandDeck/ProjectTree/ProjectNode'
import { useIssueBuilders } from '../../lib/issueBuilders'
import { useDashboardStore } from '../../lib/store'
import { openActivityFeed } from '../../lib/activityFeedRoute'
import { workLink } from '../../lib/work/workRoute'
import { useAgentsWorking } from '../../lib/selectors/agentsWorking'
import { useNeedsYouByProject, type NeedsYouItem } from '../../lib/selectors/needsYou'
import { MergeTrain } from '../merge-train/train/MergeTrain'
import { navigateToIssue } from '../AgentPillPopoverRow'
import type { DerivedIssueState } from '../../types'
import { useProjectRename } from './HomePane/useProjectRename'
import { HomeHeader } from './HomePane/HomeHeader'
import { HomeMetaLine } from './HomePane/HomeMetaLine'
import { ProjectFreshnessLine } from './HomePane/ProjectFreshnessLine'
import { HomePrimaryActions, HomeTools } from './HomePane/HomeActions'
import { HomeMessageBox } from './HomePane/HomeMessageBox'
import { useHomeMessageBox, type CreateFromHome } from './HomePane/useHomeMessageBox'
import { HomeFacts } from './HomePane/HomeFacts'
import { HomeNeedsYou } from './HomePane/HomeNeedsYou'
import { ProjectNewsLine } from './HomePane/ProjectNewsLine'
import { RecentChanges } from './HomePane/RecentChanges'
import { BrowserHomeCard } from './HomePane/BrowserHomeCard'
import { ExploreSection } from './HomePane/ExploreSection'
import { KnowledgeHomeCard } from './HomePane/KnowledgeHomeCard'
import { ArchitectureHomeCard } from '../arch-map/ArchitectureHomeCard'
import { archMapPaneSpec } from '../arch-map/archMapPaneSpec'
import { openWikiPane } from '../wiki/openWikiPane'
import { TimelapseHomeCard } from './HomePane/TimelapseHomeCard'
import { openTimelapsePane } from '../timelapse/openTimelapsePane'
import { openStartIssueDialog } from './HomePane/startIssueDialogStore'
import { useProjectChanges, useProjectSpend } from './HomePane/useHomeData'
import type { ProjectScanGap } from '../CommandDeck/projectScan'
import type { StageApi } from './types'
import home from './HomePane/home.module.css'
import { navigateToUsage } from '../usage/navigateToUsage'
import { projectSpendUsageQuery } from '../usage/OpenInUsageLink'

export interface ProjectHomeProps {
  /** Project key/name shown as the Home title. */
  projectName: string
  /** projects.yaml key — threaded to the cockpit settings panel (PAN-1693). */
  projectKey?: string
  /** Project working branch; defaults to `main`. */
  branch?: string
  /** Conversations already scoped to this project. */
  conversations?: Conversation[]
  /** Project issues/features — when present, the Pipeline panel renders.
   * Absent during load / for the no-project deck. */
  features?: ProjectFeature[]
  /** Aggregated cost per issueId (and lowercased alias), shown in row tooltips. */
  issueCosts?: Record<string, number>
  /** Per-issue cost breakdown (by-model / by-stage). */
  issueCostDetails?: Record<string, IssueCostBreakdown>
  /** Open an issue's cockpit tab (Recent changes); the Pipeline panel renders only with it. */
  onSelectFeature?: (feature: ProjectFeature) => void
  /** Open a Pipeline issue; absent = its drawer over this page. A pane window has no drawer, so it forwards to the dashboard. */
  onOpenPipelineIssue?: (issueId: string) => void
  /** Start a conversation in this deck's project, empty without a message (PAN-6404: a prop, so Home needs no deck navigation). */
  onNewConversation?: CreateFromHome
  /** Open a needs-you item; absent = the item opens itself. A pane window forwards it to the dashboard. */
  onOpenNeedsYou?: (item: NeedsYouItem) => void
  /** Open the knowledge card's wiki; absent = open its tab in this deck's store. A pane window opens it through `api`. */
  onOpenWiki?: (wiki: WikiRef) => void
  /** PAN-6397 FR-15: the session trees have not answered, so no row may read stalled or no agent. */
  agentDataPending?: boolean
  /** PAN-7251: `features` may miss issues; see `ProjectData.scan`. */
  scan?: ProjectScanGap
  /** With `scan`: when the rows from before the server's start were read. */
  keptAt?: string
  /** With `scan`: when the server asks GitHub again. */
  nextTryAt?: string
  api: StageApi
}

/** `/api/registered-projects` returns more than the shared RegisteredProject type names. */
type RegisteredProjectRow = RegisteredProject & {
  linearTeam?: string | null
  githubRepo?: string | null
  gitlabRepo?: string | null
  /** PAN-7293: the project names Linear or Rally, but its issues are read from GitHub. */
  trackerConflict?: string
}

/** GitLab repositories open on gitlab.com, the host `src/lib/anywhere/project-origin.ts` assumes. */
function repoLink(project: RegisteredProjectRow | undefined): { label: string; href: string } | undefined {
  if (project?.githubRepo) return { label: project.githubRepo, href: `https://github.com/${project.githubRepo}` }
  if (project?.gitlabRepo) return { label: project.gitlabRepo, href: `https://gitlab.com/${project.gitlabRepo}` }
  return undefined
}

function navigate(path: string, tab: string) {
  window.history.pushState({ tab }, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

function derivedForFeature(byId: Record<string, DerivedIssueState>, issueId: string): DerivedIssueState | undefined {
  return byId[issueId] ?? byId[issueId.toUpperCase()] ?? byId[issueId.toLowerCase()]
}

function singlePrefix(features: readonly ProjectFeature[] | undefined): string | null {
  // The prefix is the text before the last '-' (PAN-6397 FR-12), as issuePrefixOf reads it.
  const prefixes = new Set((features ?? []).map((f) => issuePrefixOf(f.issueId)).filter(Boolean))
  return prefixes.size === 1 ? [...prefixes][0]! : null
}

/**
 * ProjectHome — the permanent HOME tab of a project deck, rebuilt in
 * PAN-5294 and given its header band in PAN-6898. One layout with three
 * states (G-D1): the no-project deck shows only the title and the actions; a
 * registered project adds the metadata line, facts, Needs you and Recent
 * changes; with loaded issues the Pipeline panel and merge train render too.
 */
export function ProjectHome({
  projectName,
  projectKey,
  branch = 'main',
  conversations = [],
  features,
  issueCosts,
  issueCostDetails,
  onSelectFeature,
  onOpenPipelineIssue,
  onNewConversation,
  onOpenNeedsYou,
  onOpenWiki,
  agentDataPending = false,
  scan,
  keptAt,
  nextTryAt,
  api,
}: ProjectHomeProps) {
  const needsYouRef = useRef<HTMLElement>(null)
  const inReviewRef = useRef<HTMLDivElement>(null)

  const rename = useProjectRename(projectName, projectKey)
  const { data: registeredProjects } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects })
  const registered = projectKey
    ? (registeredProjects as RegisteredProjectRow[] | undefined)?.find((p) => p.key === projectKey)
    : undefined

  // Called unconditionally (hooks cannot be conditional); ignored without a key.
  const agentsWorking = useAgentsWorking({ projectKey })
  const needsYouSplit = useNeedsYouByProject(projectKey)
  const needsYou = needsYouSplit.here
  const needsYouGap = useProjectNeedsYouGap(projectKey)
  const sourceMissing = useNeedsYouPush((state) => state.firstAnswers !== null)
  const freshness = useProjectFreshness(projectKey)
  const needsYouIssueIds = useMemo(
    () => new Set(needsYou.flatMap((item) => (item.issueId ? [item.issueId.toUpperCase()] : []))),
    [needsYou],
  )

  const changes = useProjectChanges(projectKey)
  const prefix = registered?.linearTeam ?? singlePrefix(features)
  const spend = useProjectSpend(projectKey ? prefix : null, projectKey)

  const deckProjectKey = newConversationProjectKey(api.deckKey)
  const box = useHomeMessageBox({ deckKey: api.deckKey, projectKey: deckProjectKey, onNewConversation })

  const derivedByIssueId = useDashboardStore((s) => s.derivedIssueStateByIssueId)
  const openIssueDrawer = useDashboardStore((s) => s.openIssue)
  const { builders, loaded: buildersLoaded } = useIssueBuilders()
  const reviewEntries = useMemo(() => {
    const entries: BucketedFeature[] = (features ?? []).map((feature) => {
      const derived = derivedForFeature(derivedByIssueId, feature.issueId)
      return { feature, derived, phase: bucketFeaturePhase(feature, derived), builder: builders[feature.issueId.toUpperCase()] }
    })
    return groupPipelineEntries(entries, { agentsPending: agentDataPending || !buildersLoaded }).find((group) => group.key === 'review')?.entries ?? []
  }, [features, derivedByIssueId, agentDataPending, builders, buildersLoaded])

  const title = registered?.name ?? projectName
  // PAN-6397 D-11: the Pipeline card renders once features have loaded, even
  // when none is in flight, so the empty line and the backlog show.
  const showPipeline = Boolean(projectKey && features && onSelectFeature)
  // FR-12: the registered prefixes, else the features' single prefix; null while the registration loads.
  const featurePrefix = singlePrefix(features)
  const issuePrefixes: readonly string[] | null = registered?.issuePrefixes && registered.issuePrefixes.length > 0
    ? registered.issuePrefixes
    : featurePrefix
      ? [featurePrefix]
      : registeredProjects === undefined ? null : []

  const homes = useIssueHomes(registeredProjects)
  const isElsewhere = (issueId: string) => projectKey !== undefined && isHomedElsewhere(issueId, projectKey, homes)

  // With no items here there is no panel to scroll to; the others wait in the Activity feed (D-5).
  const openNeedsYou = () => {
    if (needsYou.length > 0) needsYouRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    else openActivityFeed()
  }
  // Without a Pipeline panel there is no lane to scroll to (D-7).
  const openInReview = () => {
    if (showPipeline) inReviewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    else navigate(workLink('board', { project: projectKey }), 'kanban')
  }

  return (
    <div className={home.scroll} data-testid="project-home">
      <div className={home.page}>
        <HomeHeader
          title={title}
          path={registered?.path}
          rename={projectKey ? rename : undefined}
          projectKey={projectKey}
          actions={(
            <HomePrimaryActions
              newConversationProjectKey={deckProjectKey}
              box={box}
              onStartIssue={projectKey ? () => openStartIssueDialog({ projectKey }) : undefined}
            />
          )}
          composer={box.open ? (
            <HomeMessageBox
              key={box.draftKey}
              draftKey={box.draftKey}
              creationProjectKey={deckProjectKey}
              projectLabel={title}
              projectKey={registered?.key}
              prefixes={registered?.issuePrefixes ?? []}
              isElsewhere={isElsewhere}
              features={features ?? []}
              busy={box.busy}
              error={box.error}
              onSend={box.send}
              onCollapse={box.collapse}
              onFinish={box.finishWithIssue}
            />
          ) : undefined}
          meta={projectKey ? (
            <>
              <HomeMetaLine
                projectKey={projectKey}
                repo={repoLink(registered)}
                path={registered?.path}
                branch={changes.data?.branch ?? branch}
              />
              <ProjectFreshnessLine projectKey={projectKey} />
            </>
          ) : undefined}
          facts={projectKey ? (
            <HomeFacts
              agents={agentsWorking}
              needsYou={needsYouSplit}
              needsYouGap={needsYouGap}
              sourceMissing={sourceMissing}
              inReview={{
                count: reviewEntries.length,
                prNumbers: reviewEntries.flatMap((entry) => (entry.derived?.pr ? [entry.derived.pr.number] : [])),
                scan,
                keptAt,
              }}
              gap={gapAge(freshness.project, freshness.nowMs)}
              changes={changes}
              spend={spend.data ?? null}
              spendUnavailable={!prefix}
              spendError={spend.isError}
              onAgents={() => navigate('/agents', 'agents')}
              onNeedsYou={openNeedsYou}
              onInReview={openInReview}
              onLanded={() => api.openDock?.({ tab: 'changes' })}
              onSpend={() => navigateToUsage(projectSpendUsageQuery(prefix))}
            />
          ) : undefined}
          tools={(
            <HomeTools
              projectKey={projectKey}
              title={title}
              projectPath={registered?.path}
              onFiles={() => api.openDock?.({ tab: 'files' })}
              onChanges={() => api.openDock?.({ tab: 'changes' })}
              onTerminal={api.toggleTerminal}
              onBrowser={() => api.openPane({ paneType: 'browser', label: 'Browser', browserOwner: { kind: 'floating' } })}
            />
          )}
        />

        <div className={`${home.col} ${home.body}`}>
          {projectKey && <ProjectNewsLine key={projectKey} projectKey={projectKey} />}
          {registered?.trackerConflict && (
            <p role="note" aria-label="Tracker setting" className="rounded-[10px] border badge-border-state-needs-you bg-card px-3 py-2 text-[13px] text-foreground">
              {/* Text between backticks is a setting. */}
              {registered.trackerConflict.split('`').map((part, i) => (i % 2 ? <code key={i} className="font-mono text-[12px]">{part}</code> : part))}
            </p>
          )}
          {registered?.staysLocal && (
            <p role="note" aria-label="Where the project is" className="rounded-[10px] border border-border bg-card px-3 py-2 text-[13px] text-foreground">
              Stays on this computer. Overdeck never pushes this project, so there is no other copy of it.
            </p>
          )}
          {registered?.plainFolder && (
            <p role="note" aria-label="A folder without Git" className="rounded-[10px] border border-border bg-card px-3 py-2 text-[13px] text-foreground">
              Planning and conversations work here. Building needs a Git repository.
            </p>
          )}
          {projectKey && needsYou.length > 0 && <HomeNeedsYou ref={needsYouRef} items={needsYou} onOpen={onOpenNeedsYou} />}

          {showPipeline && (
            <ProjectOverview
              projectName={projectName}
              projectKey={projectKey}
              features={features!}
              issueCosts={issueCosts ?? {}}
              issueCostDetails={issueCostDetails}
              onOpenIssue={(id) => (onOpenPipelineIssue ?? openIssueDrawer)(id)}
              needsYouIssueIds={needsYouIssueIds}
              inReviewRef={inReviewRef}
              issuePrefixes={issuePrefixes}
              isElsewhere={isElsewhere}
              agentsPending={agentDataPending}
              scan={scan}
              keptAt={keptAt}
              nextTryAt={nextTryAt}
              onStartIssue={projectKey ? () => openStartIssueDialog({ projectKey }) : undefined}
            />
          )}

          {projectKey && !showPipeline && (
            // G-D1: with no issues loaded the Pipeline panel is hidden, but a
            // running merge train still shows (it renders nothing without one).
            <MergeTrain placement="project" projectKey={projectKey} active onNavigateIssue={navigateToIssue} />
          )}

          {projectKey && (
            <RecentChanges
              changes={changes}
              conversations={conversations}
              features={features ?? []}
              onOpenConversation={(name, conversationTitle) => api.openOrFocusAgentPane(name, conversationTitle)}
              onSelectFeature={(feature) => onSelectFeature?.(feature)}
              onAllChanges={() => api.openDock?.({ tab: 'changes' })}
            />
          )}

          {projectKey && (
            <div className={home.pair}>
              <BrowserHomeCard
                projectKey={projectKey}
                features={features ?? []}
                onOpenBrowser={(url) => api.openPane({
                  paneType: 'browser',
                  label: 'Browser',
                  browserOwner: { kind: 'floating' },
                  ...(url ? { browserInitialUrl: url } : {}),
                })}
              />
              <ExploreSection>
                <KnowledgeHomeCard
                  projectKey={projectKey}
                  onBrowse={(wiki) => (onOpenWiki ? onOpenWiki(wiki) : openWikiPane(api.deckKey, wiki))}
                />
                <ArchitectureHomeCard
                  projectKey={projectKey}
                  onOpenMap={(mapName) => api.openPane(archMapPaneSpec({ projectKey, mapName }))}
                />
                <TimelapseHomeCard
                  onOpen={() => openTimelapsePane(api.deckKey, { kind: 'project', projectKey }, `project:${projectKey}`, 'Timelapse')}
                />
              </ExploreSection>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
