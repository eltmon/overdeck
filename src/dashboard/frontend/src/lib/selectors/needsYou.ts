// Needs you: the one list of things a human must act on (PAN-5287 §6.5, D-8, WI-S6).
//
// Every surface that counts or lists needs-you items must use this selector, so they agree. What
// is in the list, and what stands for what, is decided in packages/contracts/src/needs-you-list.ts,
// which the server runs too (PAN-7283). This file takes the server's list, or runs the same rules on
// the page's own feeds when there is none, takes out what this tab answered or dismissed, and says
// how each item opens.

import { useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useShallow } from 'zustand/react/shallow'
import {
  countNeedsYou,
  buildNeedsYouList,
  type ChatPlaceNoticeRow,
  dismissedNeedsYouItems,
  type FeedRow,
  needsYouTick,
  type NeedsYouListItem,
  type NeedsYouResolution,
  openNeedsYouItems,
  subjectsBesideHold,
  usageLimitHoldLabel,
  type DerivedIssueState,
} from '@overdeck/contracts'
import { useDashboardStore, selectIssues, type PendingInputSubject } from '../store'
import { usePendingInputSubjects, useDecisions, type Decision } from '../useDecisions'
import { openActivityFeed } from '../activityFeedRoute'
import { useAskUserQuestionUiStore } from '../askUserQuestionUiStore'
import { navigateToDecisionSubject, openPendingInputSubject } from '../navigateToDecision'
import { openAgentRequestDialog } from '../agentRequestDialogStore'
import { openAgentQuestionDialog } from '../agentQuestionDialogStore'
import { openNeedsYouDialog } from '../needsYouDialogStore'
import { namedQuestionIds, useAgentQuestionFeed } from '../agentQuestions'
import { useRestartRecoveryDialogStore } from '../restartRecoveryDialogStore'
import { type PushedNeedsYouList, usePushedNeedsYouList } from '../needsYouPush'
import { useDismissedPlanUsageAlerts } from '../planUsageAlerts'
import { withNewerAnswers } from '../needsYouNewerAnswers'
import { requestRevealNeedsYou } from '../flywheelReveal'
import { useFlywheelStatus } from '../flywheelApi'
import { navigateToIssue } from '../../components/AgentPillPopoverRow'
import { familyLink } from '../../components/activityFeed/feedText'
import { openPath } from '../../components/home/advanced/homeLinks'
import { needsYouRows, type NeedsYouRow } from '../../components/flywheel/needsYouRows'
import { useProjectResolver, type ProjectResolver } from './projectOf'

export { flywheelRowIssueIds, isSubjectUnresolved, pendingInputItemKey, type NeedsYouKind } from '@overdeck/contracts'

export interface NeedsYouItem extends NeedsYouListItem {
  open(): void
  /** The first of `subjects`, so a surface can render its answer controls (S-D12). */
  subject?: PendingInputSubject
}

export interface NeedsYouSources {
  subjects: readonly PendingInputSubject[]
  resolution: NeedsYouResolution
  derived: Readonly<Record<string, DerivedIssueState>>
  /** needsYouRows(needsYouTick(status)): the current run's tick, else the previous run's (PAN-5666); else []. */
  flywheelRows: readonly NeedsYouRow[]
  decisions: readonly Decision[]
  issueTitles: ReadonlyMap<string, string>
  projectOf: ProjectResolver
  /** The Activity rows; only those that need a person are listed. */
  feedRows?: readonly FeedRow[]
  permissions?: ReadonlyArray<{ requestId: string; agentId: string }>
}

/** Issue id (upper-cased) → title, from the store's `{ id, title }` issue rows. */
function issueTitleMap(issues: readonly unknown[]): Map<string, string> {
  const titles = new Map<string, string>()
  for (const row of issues as Array<{ id?: unknown; title?: unknown }>) {
    if (typeof row?.id === 'string' && row.id && typeof row.title === 'string' && row.title) {
      titles.set(row.id.toUpperCase(), row.title)
    }
  }
  return titles
}

/** Opens the Flywheel page's Status tab at the needs-you card for `rowKey`, or at the block. */
function openFlywheel(rowKey?: string): void {
  requestRevealNeedsYou(rowKey)
  openPath('/flywheel')
}

/** The issue whose page answers a decision: only a broken connection of an agent on this machine has one (PAN-8220). */
function issueOfDecision(decision: Decision): string | undefined {
  const onIssue = decision.source !== 'conversation' && !decision.remote && decision.kinds.includes('connectionBroke')
  return onIssue ? decision.issueId : undefined
}

/**
 * Opens where a decision is answered. The dialog is the default (PAN-8220): a kind that nobody thought
 * of here still shows its text, and never does nothing. `needsYouTargets.test.ts` has a row for each kind.
 */
function openDecision(key: string, decision: Decision): void {
  if (issueOfDecision(decision)) navigateToDecisionSubject(decision)
  else if (decision.agentRequest) openAgentRequestDialog(decision.agentRequest.id)
  else if (decision.agentQuestion) openAgentQuestionDialog(decision.agentQuestion.id)
  // PAN-5803: the restart-recovery offer has no page; Open shows its dialog.
  else if (decision.backendRestart) useRestartRecoveryDialogStore.getState().openDialog()
  // PAN-5856: the usage-limit hold has no subject page; its card lives in Activity.
  else if (decision.usageLimitHold) openActivityFeed()
  // PAN-6057: a near-limit row has no subject; Open shows the provider's usage details.
  else if (decision.planUsageAlert) openPlanUsageDetails(decision.planUsageAlert.provider)
  // A conversation has a page, on a linked machine too.
  else if (decision.source === 'conversation') navigateToDecisionSubject(decision)
  else openNeedsYouDialog({ key, decision })
}

/**
 * An agent without an issue has no page (PAN-8220). Its question or plan has a window of its own, but not
 * behind a permission prompt, which has to be answered first.
 */
function hasNoPage(subject: PendingInputSubject): boolean {
  const hasWindow = subject.permissionView === undefined && (subject.pendingAskUserQuestion != null || subject.pendingProposedPlan != null)
  return subject.source === 'agent' && !subject.issueId && !hasWindow
}

/** Opens what the item is about. */
function openItem(item: NeedsYouListItem): void {
  const subject = item.subjects?.[0]
  if (subject && hasNoPage(subject)) openNeedsYouDialog(item)
  else if (subject) openPendingInputSubject(subject)
  else if (item.decision) openDecision(item.key, item.decision)
  // The row's card is where the user acts on it; the target stays a secondary link on surfaces.
  else if (item.kind === 'flywheel') openFlywheel(item.key.slice('flywheel:'.length))
  else if (item.entry) openPath(item.entry.link ?? familyLink(item.entry.family))
  else if (item.issueId) navigateToIssue(item.issueId)
}

/** The issue whose drawer `open()` of the item leads to; undefined when it opens anything else. Follows `openItem`. */
export function issueOpenedBy(item: NeedsYouListItem): string | undefined {
  const { decision, subjects } = item
  const subject = subjects?.[0]
  if (subject) return subject.source === 'conversation' ? undefined : subject.issueId
  if (decision) return issueOfDecision(decision)
  return item.kind === 'flywheel' || item.entry ? undefined : item.issueId
}

/** The reset time in the hold's label is in the reader's own time zone, not the server's. */
function inLocalTime(item: NeedsYouListItem): NeedsYouListItem {
  const hold = item.decision?.usageLimitHold
  if (!item.decision || !hold) return item
  const label = usageLimitHoldLabel(hold)
  return { ...item, title: label, decision: { ...item.decision, label } }
}

/** The title of a "People to allow" item. It names the place, so it is for the operator's own lists only. */
export function chatPlaceTitle({ provider, label }: ChatPlaceNoticeRow): string {
  if (label) return `People to allow in “${label}”`
  return `People to allow in a ${provider === 'slack' ? 'Slack channel' : 'Google Chat space'}`
}

/** The shared list leaves the name of a chat place out, because agents read it; `decision.label` stays as it is (PAN-8220). */
function withPlaceName(item: NeedsYouListItem): NeedsYouListItem {
  const place = item.decision?.chatPlace
  return place ? { ...item, title: chatPlaceTitle(place) } : item
}

function openable(item: NeedsYouListItem): NeedsYouItem {
  return { ...item, ...(item.subjects ? { subject: item.subjects[0] } : {}), open: () => openItem(item) }
}

/** The shared list as this tab shows it: without what it answered or dismissed, and each item openable. */
export function shownNeedsYouItems(list: readonly NeedsYouListItem[], resolution: NeedsYouResolution): NeedsYouItem[] {
  return openNeedsYouItems(list, resolution).map((item) => openable(withPlaceName(inLocalTime(item))))
}

/** The list from this page's own feeds, by the same rules as the server's. */
function ownNeedsYouList(sources: Omit<NeedsYouSources, 'resolution'>): NeedsYouListItem[] {
  const { issueTitles, ...rest } = sources
  const hold = sources.decisions.find((decision) => decision.usageLimitHold)?.usageLimitHold
  return buildNeedsYouList({ ...rest, subjects: subjectsBesideHold(sources.subjects, hold), titles: issueTitles })
}

export function buildNeedsYouItems(sources: NeedsYouSources, opts?: { projectKey?: string }): NeedsYouItem[] {
  const items = shownNeedsYouItems(ownNeedsYouList(sources), sources.resolution)
  return opts?.projectKey ? items.filter((item) => item.projectKey === opts.projectKey) : items
}

/**
 * The Flywheel's needs-you rows: the current run's tick, else the previous run's (PAN-5666).
 * An item that names a question (`q-…`) is left out: the question's own card stands for it (PAN-7201).
 * `poll: false` reads the cache only and never fetches (NFR-1); the top bar's observer polls it.
 */
export function useFlywheelNeedsYouRows(opts: { poll?: boolean } = {}): NeedsYouRow[] {
  const poll = opts.poll ?? true
  const { data: flywheelStatus } = useFlywheelStatus(poll ? { refetchInterval: 30_000 } : { enabled: false })
  // Before a fresh run's first tick, the previous run's open items stay listed (PAN-5666).
  const lastTick = flywheelStatus?.lastTick ?? null
  const previousRun = flywheelStatus?.previousRun
  const questions = useAgentQuestionFeed({ poll })
  return useMemo(() => {
    const tick = needsYouTick({ lastTick, previousRun })
    return tick ? needsYouRows(tick).filter((row) => namedQuestionIds(row.text, questions).length === 0) : []
  }, [lastTick, previousRun, questions])
}

/** PAN-6057: the plan-usage widget's drill-in for a provider (the event PlanUsageWidget listens to). */
function openPlanUsageDetails(provider: string): void {
  window.dispatchEvent(new CustomEvent('overdeck:open-plan-usage', { detail: { provider } }))
}

export interface NeedsYou {
  /** What needs the operator now. `countNeedsYou` of it is the number on every surface. */
  items: NeedsYouItem[]
  /** What this tab closed without an answer and still waits. Never counted; Activity shows it, so that it can be found again. */
  dismissed: NeedsYouItem[]
}

function waitingAgentIds(pushed: PushedNeedsYouList | null): string[] {
  return pushed?.items.flatMap((item) => item.subjects?.flatMap((subject) => (subject.source === 'agent' ? [subject.agentId] : [])) ?? []) ?? []
}

/** The one list, as this tab shows it: the server's while it is current, else built from the page's own feeds. */
export function useNeedsYou(): NeedsYou {
  const pushed = usePushedNeedsYouList()
  const client = useQueryClient()
  const subjects = usePendingInputSubjects()
  const decisions = useDecisions()
  const answeredToolUseIds = useAskUserQuestionUiStore((s) => s.answeredToolUseIds)
  const dismissedSubjectIds = useAskUserQuestionUiStore((s) => s.dismissedSubjectIds)
  const resolvedPlanToolUseIds = useAskUserQuestionUiStore((s) => s.resolvedPlanToolUseIds)
  const dismissedPlanSubjectIds = useAskUserQuestionUiStore((s) => s.dismissedPlanSubjectIds)
  const dismissedAlerts = useDismissedPlanUsageAlerts()
  const derived = useDashboardStore((s) => s.derivedIssueStateByIssueId)
  const issues = useDashboardStore(selectIssues)
  // Only what the list can use, so that another agent's or another row's news does not build it again.
  const knownAgentIds = useDashboardStore(useShallow((s) => waitingAgentIds(pushed).filter((id) => s.agentsById[id] !== undefined)))
  const feedRows = useDashboardStore(useShallow((s) => Object.values(s.activityFeedByKey).filter((row) => row.needsYou)))
  const permissions = useDashboardStore((s) => s.channelPermissionRequestsById)
  const projectOf = useProjectResolver()
  const issueTitles = useMemo(() => issueTitleMap(issues), [issues])
  const flywheelRows = useFlywheelNeedsYouRows()

  return useMemo(() => {
    const list = pushed
      ? withNewerAnswers(pushed.items, {
          subjects,
          decisions,
          isNewer: (queryKey) => (client.getQueryState(queryKey)?.dataUpdatedAt ?? 0) > pushed.at,
          knowsAgent: (id) => knownAgentIds.includes(id),
          dismissedDecisionIds: dismissedAlerts,
        })
      : ownNeedsYouList({ subjects, decisions, derived, flywheelRows, issueTitles, projectOf, feedRows, permissions: Object.values(permissions ?? {}) })
    const resolution = { answeredToolUseIds, dismissedSubjectIds, resolvedPlanToolUseIds, dismissedPlanSubjectIds }
    return { items: shownNeedsYouItems(list, resolution), dismissed: dismissedNeedsYouItems(list, resolution).map(openable) }
  }, [
    pushed, client, subjects, decisions, knownAgentIds, dismissedAlerts, derived, flywheelRows, issueTitles, projectOf, feedRows, permissions,
    answeredToolUseIds, dismissedSubjectIds, resolvedPlanToolUseIds, dismissedPlanSubjectIds,
  ])
}

export function useNeedsYouItems(): NeedsYouItem[] {
  return useNeedsYou().items
}

export interface ProjectNeedsYou {
  /** Items filed under the project, in the shared order. */
  here: NeedsYouItem[]
  /** Every other item in the top bar's count: another project's, or no project's. */
  outside: number
}

/** PAN-6898: the shared list split by project, so what `here` counts plus `outside` is always the top bar's number. */
export function splitNeedsYouByProject(items: readonly NeedsYouItem[], projectKey: string | undefined): ProjectNeedsYou {
  if (!projectKey) return { here: [], outside: 0 }
  const here = items.filter((item) => item.projectKey === projectKey)
  return { here, outside: countNeedsYou(items) - countNeedsYou(here) }
}

export function useNeedsYouByProject(projectKey: string | undefined): ProjectNeedsYou {
  return splitNeedsYouByProject(useNeedsYouItems(), projectKey)
}
