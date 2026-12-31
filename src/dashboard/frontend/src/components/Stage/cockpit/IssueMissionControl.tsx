/**
 * PAN-5246: the Stage frame of the issue view. It owns the Stage route's tab
 * state — choosing the opening tab with openingIssueTab when the URL names
 * none, and writing every tab click to the URL with history.replaceState
 * (PAN-6326), and following an address that an opener or Back gives the open
 * page (PAN-8030) — and the Stage-only title-row extras (breadcrumb, Open
 * tracker); the view itself is IssueTitleRow + IssueDetail, the same
 * components the drawer renders.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { ExternalLink } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { selectAgents, selectIsBootstrapped, useDerivedIssueState, useDashboardStore, openingTabInputFrom } from '../../../lib/store'
import { IssueDetail } from '../../issue-detail/IssueDetail'
import { openingIssueTab, resolveIssueTab, type OpeningTab } from '../../issue-detail/issueTabs'
import { ISSUE_ADDRESS_EVENT } from '../../issue-link/useOpenFullPage'
import { IssueView } from '../../issue-view/IssueView'
import { IssueTitleRow } from '../../issue-view/IssueTitleRow'
import { IssueActionMenu } from '../../IssueActionMenu/IssueActionMenu'
import { IssueStartProblem } from '../../issue-view/IssueStartProblem'
import { useIssueRecord } from '../../issue-view/useIssueRecord'
import { MissionConversationTab } from './MissionConversationTab'
import type { PaneType } from '../../../lib/panesStore'
import { trackerIssueUrl } from '../../../lib/issueLinks'
import { getCockpitRouteFromPath } from '../../../App/routes'
import type { Agent } from '../../../types'

export interface IssueMissionControlProps {
  issueId: string
  title: string
  branch: string
  /** Active project name for the breadcrumb (e.g. "overdeck"). */
  projectName?: string
  launcher: ReactNode
  agentDock: ReactNode
  actionDock: ReactNode
  timeline: ReactNode
  onOpenPane: (paneType: PaneType) => void
}

/**
 * False when the path is another issue's cockpit route, so its `?tab=` is not ours (PAN-6326 D-10), and when the
 * address names the issue of the open drawer, whose tab it is (PAN-8027).
 */
function urlBelongsTo(issueId: string): boolean {
  if (new URLSearchParams(window.location.search).has('issue')) return false
  const cockpit = getCockpitRouteFromPath()
  return !cockpit || cockpit.issue.toLowerCase() === issueId.toLowerCase()
}

/** The explicit `?tab=` value, normalised; null when absent, unknown or another issue's (PAN-6326). */
function stageTabFromUrl(issueId: string): string | null {
  if (typeof window === 'undefined' || !urlBelongsTo(issueId)) return null
  return resolveIssueTab(new URLSearchParams(window.location.search).get('tab'))?.value ?? null
}

/** The agent whose session the explicit tab shows; the drawer's "Full page" button names it (PAN-8027). */
function stageAgentFromUrl(issueId: string): string | undefined {
  if (typeof window === 'undefined' || !urlBelongsTo(issueId)) return undefined
  return new URLSearchParams(window.location.search).get('agent') ?? undefined
}

/**
 * PAN-6326: the frame's tab state for one issue. `explicit` is a tab the URL or a click
 * named. `opening` is the rule's choice, made once, after the store is bootstrapped.
 */
type StageTabState = { issueId: string; explicit: string | null; agentId: string | undefined; opening: OpeningTab | null }

function tabStateFromUrl(issueId: string): StageTabState {
  return { issueId, explicit: stageTabFromUrl(issueId), agentId: stageAgentFromUrl(issueId), opening: null }
}

export function IssueMissionControl({ issueId, title, projectName, launcher, agentDock, actionDock, timeline }: IssueMissionControlProps) {
  // PAN-4560: the filter returns existing entries, so useShallow keeps the
  // array while this issue's agents are unchanged and another issue's agent
  // changes do not re-render the frame.
  const issueAgents = useDashboardStore(useShallow((s) =>
    (selectAgents(s) as Agent[]).filter((a) => a.issueId?.toLowerCase() === issueId.toLowerCase())))
  const derived = useDerivedIssueState(issueId)
  const record = useIssueRecord(issueId)
  const [tabState, setTabState] = useState<StageTabState>(() => tabStateFromUrl(issueId))
  const bootstrapped = useDashboardStore(selectIsBootstrapped)
  if (tabState.issueId !== issueId) {
    // FR-10: another issue in the same frame chooses again.
    setTabState(tabStateFromUrl(issueId))
  } else if (tabState.explicit === null && tabState.opening === null && bootstrapped) {
    // D-4, D-7: choose the opening tab once, on the first render after bootstrap.
    setTabState({ ...tabState, opening: openingIssueTab(openingTabInputFrom(derived, issueAgents)) })
  }
  useEffect(() => {
    const follow = () => {
      // `urlBelongsTo` alone is also true on `/issues/<other>`, where a page in the background would change its tab.
      if (getCockpitRouteFromPath()?.issue.toLowerCase() !== issueId.toLowerCase()) return
      const next = tabStateFromUrl(issueId)
      if (next.explicit !== null) setTabState((state) => ({ ...next, opening: state.opening }))
    }
    window.addEventListener(ISSUE_ADDRESS_EVENT, follow)
    window.addEventListener('popstate', follow)
    return () => {
      window.removeEventListener(ISSUE_ADDRESS_EVENT, follow)
      window.removeEventListener('popstate', follow)
    }
  }, [issueId])
  const current = tabState.issueId === issueId ? tabState : null
  const tab = current?.explicit ?? current?.opening?.value ?? 'conversation'
  const selectTab = (next: string) => {
    setTabState({ issueId, explicit: next, agentId: current?.agentId, opening: current?.opening ?? null })
    if (typeof window === 'undefined' || !urlBelongsTo(issueId)) return
    const url = new URL(window.location.href)
    url.searchParams.set('tab', next)
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }
  const headerTitle = record.issue?.title
    || (title && title.toUpperCase() !== issueId.toUpperCase() ? title : null)
  const trackerHref = trackerIssueUrl(issueId, record.issue?.url)

  return (
    // PAN-7978: the key drops pending and failed actions of the issue before, in the header and in the detail.
    // PAN-8083, PAN-8265: with `whole-scroll:` this box is the one scroller, as the drawer is. `isolate` keeps the `z-40` of the row
    // of tabs and the message box below the scrims of the side columns. It has no scroll anchoring there: the browser holds
    // on to something below a tab that is still loading and drags the view to the end.
    <IssueView key={issueId} issueId={issueId} density="cockpit" data-issue-scroller="" className="@container flex h-full min-h-0 flex-col bg-background whole-scroll:isolate whole-scroll:[overflow-anchor:none] whole-scroll:overflow-y-auto whole-scroll:overflow-x-hidden">
      <header data-section="Header bar" className="shrink-0">
        <IssueTitleRow
          issueId={issueId}
          title={headerTitle ?? null}
          titleStatus={record.status}
          agents={issueAgents}
          trackerStatus={record.issue?.status}
          heading="h1"
          leading={(
            <span data-testid="header-breadcrumb" className="hidden shrink-0 items-center gap-[6px] whitespace-nowrap text-[12px] text-muted-foreground @[900px]:inline-flex">
              {projectName ? <>{projectName} / </> : null}Issues /
            </span>
          )}
          actions={<IssueActionMenu issueId={issueId} mode="next-step" planAhead />}
          notice={<IssueStartProblem issueId={issueId} />}
          trailing={trackerHref ? (
            <a
              data-testid="header-tracker-link"
              href={trackerHref}
              target="_blank"
              rel="noreferrer"
              title={`Open ${issueId} on its tracker`}
              aria-label={`Open ${issueId} on its tracker`}
              className="inline-flex h-[26px] shrink-0 items-center gap-[6px] whitespace-nowrap rounded-[var(--radius)] border border-border px-[9px] text-[12px] font-medium text-body-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ExternalLink aria-hidden className="h-[14px] w-[14px]" /><span className="hidden @[420px]:inline">Tracker</span>
            </a>
          ) : null}
        />
      </header>
      <IssueDetail
        issueId={issueId}
        density="page"
        agents={issueAgents}
        derived={derived}
        tab={tab}
        onSelectTab={selectTab}
        focusAgentId={current?.agentId ?? (current?.explicit ? undefined : current?.opening?.agentId)}
        detailsFooter={<MissionConversationTab launcher={launcher} agentDock={agentDock} actionDock={actionDock} timeline={timeline} />}
      />
    </IssueView>
  )
}
