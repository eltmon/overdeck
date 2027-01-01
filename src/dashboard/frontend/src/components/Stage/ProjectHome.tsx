import { useMemo, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { WikiRef } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'
import type { Conversation } from '../CommandDeck/ConversationList'
import { fetchRegisteredProjects, type RegisteredProject } from '../CommandDeck/UnknownProjectState'
import { newConversationProjectKey } from '../../lib/lastProject'
import { useConnectionState } from '../../lib/connectionState'
import { useNeedsYouPush, useNeedsYouReading, useProjectNeedsYouGap } from '../../lib/needsYouPush'
import { gapAge, useProjectFreshness } from '../../lib/projectFreshness'
import { ProjectOverview, type IssueCostBreakdown } from '../CommandDeck/ProjectOverview'
import { isHomedElsewhere, useIssueHomes } from '../../lib/issueHomes'
import { issuePrefixOf, useOrderBooksReading, useSequenceKnown } from '../backlog/list/useProjectBacklog'
import { bucketFeaturePhase, type BucketedFeature } from '../CommandDeck/pipeline-helpers'
import { useHeldLanes, type HeldLanes } from '../CommandDeck/useHeldLanes'
import { useStandingsReading } from '../issue-times/useWordsOf'
import { useOneProjectNews } from '../../lib/projectNews'
import { issueByIdentifier } from '../../lib/selectors/issueIndex'
import type { ProjectFeature } from '../CommandDeck/ProjectTree/ProjectNode'
import { useIssueBuilders } from '../../lib/issueBuilders'
import { selectIsBootstrapped, useDashboardStore } from '../../lib/store'
import { openActivityFeed } from '../../lib/activityFeedRoute'
import { workLink } from '../../lib/work/workRoute'
import { useAgentsWorking } from '../../lib/selectors/agentsWorking'
import { useNeedsYouByProject, type NeedsYouItem } from '../../lib/selectors/needsYou'
import { MergeTrain } from '../merge-train/train/MergeTrain'
import { TRAIN_PLACE, useMergeTrainShown } from '../merge-train/train/useMergeTrainBoard'
import { WaitingLine } from '../needsYou/WaitingLine'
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
import { timelapsePaneSpec } from '../timelapse/openTimelapsePane'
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

/** The place of the panel "Needs you" when nothing needs the person: it has no room. */
const NO_PANEL = 'needs:0'

/** A part above the table. While nothing is known of it, its room stays. */
function Place({ name, height, children }: { name: string; height: number | undefined; children: ReactNode }) {
  return <div data-place={name} aria-hidden={!children || undefined} className="relative" style={{ minHeight: height }}>{children}</div>
}

/**
 * The rows of the panel "Needs you" and its place. While the page holds its places, a panel that is drawn keeps its rows,
 * so that an answer being typed stays, and a new row waits for the step. Before that, it is an empty room.
 */
function useHeldPanel(items: readonly NeedsYouItem[], key: string, { held, above }: Pick<HeldLanes, 'held' | 'above'>): { items: readonly NeedsYouItem[]; place: string } {
  const [drawn, setDrawn] = useState<{ place: string; keys: readonly string[] } | null>(null)
  if (!held) {
    if (drawn) setDrawn(null)
    return { items, place: key }
  }
  if (above.has(key)) {
    const keys = items.map((item) => item.key)
    if (drawn?.place !== key || drawn.keys.join('\n') !== keys.join('\n')) setDrawn({ place: key, keys })
    return { items, place: key }
  }
  if (drawn) return { items: items.filter((item) => drawn.keys.includes(item.key)), place: drawn.place }
  return { items: [], place: [...above.keys()].find((place) => place.startsWith('needs:') && place !== NO_PANEL) ?? NO_PANEL }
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
  const { data: registeredProjects, isPending: projectsPending } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects })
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
  const entries = useMemo(() => (features ?? []).map((feature): BucketedFeature => {
    const derived = derivedForFeature(derivedByIssueId, feature.issueId)
    return { feature, derived, phase: bucketFeaturePhase(feature, derived), builder: builders[feature.issueId.toUpperCase()] }
  }), [features, derivedByIssueId, builders])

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

  // PAN-8285: while the page reads, the lanes and what stands above them keep their last places.
  const issuesRaw = useDashboardStore((s) => s.issuesRaw)
  const statesLoaded = useDashboardStore(selectIsBootstrapped)
  // `statesLoaded` is also true for the states of the browser's cache, before any live one.
  const liveSnapshot = useConnectionState((s) => s.liveSnapshot)
  const standingsReading = useStandingsReading()
  const needsYouReading = useNeedsYouReading()
  const { news, answered: newsAnswered } = useOneProjectNews(projectKey)
  const train = useMergeTrainShown(showPipeline ? projectKey : undefined)
  const booksReading = useOrderBooksReading(null)
  const sequenceKnown = useSequenceKnown(projectKey ?? null)
  const runningUnknown = entries.length === 0 && (!statesLoaded || (scan !== undefined && scan !== 'failed' && !keptAt))
  // The number of its rows decides the height of the panel, so a panel with another number is another place.
  const needsKey = `needs:${needsYou.length}`
  const lanes = useHeldLanes({
    name: `project:${projectKey}`,
    entries,
    options: { agentsPending: agentDataPending || !buildersLoaded },
    reading: showPipeline && (standingsReading || !liveSnapshot || runningUnknown || projectsPending || needsYouReading || !newsAnswered || !train.answered),
    closed: sequenceKnown && !booksReading && issuePrefixes !== null,
    titleOf: (id) => issueByIdentifier(issuesRaw, id)?.title,
    above: { keys: [...(news ? ['news'] : []), ...(needsYouReading ? [] : [needsKey])], first: [NO_PANEL], width: window.innerWidth },
    // A line that came before the lanes would keep them away.
    below: train.shown && !runningUnknown ? [TRAIN_PLACE] : [],
  })
  const review = lanes.groups.find((lane) => lane.key === 'review')
  const { items: needsYouShown, place: needsYouPlace } = useHeldPanel(needsYou, needsKey, lanes)

  /** The person asks for a part of the page, so it shows what is known now. */
  const show = (part: { current: HTMLElement | null }) => {
    flushSync(lanes.release)
    part.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  // With no items here there is no panel to scroll to; the others wait in the Activity feed (D-5).
  const openNeedsYou = () => {
    if (needsYou.length > 0) show(needsYouRef)
    else openActivityFeed()
  }
  // Without a Pipeline panel there is no lane to scroll to (D-7).
  const openInReview = () => {
    if (showPipeline) show(inReviewRef)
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
                count: review?.count ?? 0,
                prNumbers: (review?.entries ?? []).flatMap((entry) => (entry.derived?.pr ? [entry.derived.pr.number] : [])),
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
          <div {...lanes.listProps} className={home.held}>
          {projectKey && (lanes.held ? lanes.above.has('news') : news) && (
            <Place name="news" height={lanes.above.get('news')}>{news && <ProjectNewsLine key={projectKey} projectKey={projectKey} />}</Place>
          )}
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
          {projectKey && needsYouPlace !== NO_PANEL && (
            <Place name={needsYouPlace} height={lanes.above.get(needsYouPlace)}>
              {needsYouShown.length > 0 ? <HomeNeedsYou ref={needsYouRef} items={needsYouShown} onOpen={onOpenNeedsYou} />
                : needsYou.length > 0 && !needsYouReading && <WaitingLine items={needsYou} onShow={() => show(needsYouRef)} className="absolute left-0 top-0 text-[13px]" />}
            </Place>
          )}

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
              held={lanes}
            />
          )}
          </div>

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
                  onOpen={() => api.openPane(timelapsePaneSpec({ kind: 'project', projectKey }, `project:${projectKey}`, 'Timelapse'))}
                />
              </ExploreSection>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
