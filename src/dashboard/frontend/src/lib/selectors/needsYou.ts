// Needs you: the one list of things a human must act on (PAN-5287 §6.5, D-8, WI-S6).
//
// Every surface that counts or lists needs-you items must use this selector,
// so they agree. Sources, in order, each deduplicated by item key:
//   (a) pending input on agents and conversations (questions, plans, permissions);
//   (b) issues whose derived state says `attention: 'needs-you'`;
//   (c) the Flywheel's needs-you rows, one item per row; a row naming an issue
//       replaces only that issue's placeholder item (PAN-5684). Every row opens
//       its own card on the Flywheel page, where the context, any action, the
//       external link and the conversation are;
//   (d) every other decision (fleet rows, unreachable machines, disk alert,
//       harness updates, restart recovery, MCP sign-ins, connector notices,
//       agent requests, and any decision kind added later).

import { useMemo } from 'react'
import { needsYouTick, type DerivedIssueState } from '@overdeck/contracts'
import { useDashboardStore, selectIssues, type PendingInputSubject } from '../store'
import { usePendingInputSubjects, useDecisions, type Decision } from '../useDecisions'
import { openActivityFeed } from '../activityFeedRoute'
import { useAskUserQuestionUiStore } from '../askUserQuestionUiStore'
import { navigateToDecisionSubject, openPendingInputSubject } from '../navigateToDecision'
import { openAgentRequestDialog } from '../agentRequestDialogStore'
import { openAgentQuestionDialog } from '../agentQuestionDialogStore'
import { namedQuestionIds, questionIssueIds, useAgentQuestionFeed } from '../agentQuestions'
import { useRestartRecoveryDialogStore } from '../restartRecoveryDialogStore'
import { describePendingInput } from '../pendingInput'
import { formatIssueRef } from '../issueLabel'
import { requestRevealNeedsYou } from '../flywheelReveal'
import { isParsableNeedsYouTarget } from '../needsYouTarget'
import { useFlywheelStatus } from '../flywheelApi'
import { navigateToIssue } from '../../components/AgentPillPopoverRow'
import { needsYouRows, type NeedsYouRow } from '../../components/flywheel/needsYouRows'
import { useProjectResolver, type ProjectResolver } from './projectOf'

export type NeedsYouKind = 'pending-input' | 'issue' | 'flywheel' | 'decision'

export interface NeedsYouItem {
  /** 'issue:<ID>' | 'conversation:<name>' | 'agent:<id>' | 'flywheel:<needsYouItemKey(text)>' | 'decision:<id>' */
  key: string
  kind: NeedsYouKind
  projectKey?: string
  title: string
  ask: string
  since?: string
  open(): void
  /** The pending-input subject behind the item, so a surface can render answer controls (S-D12). */
  subject?: PendingInputSubject
  /** The decision behind the item (S-D12). */
  decision?: Decision
  /** The upper-case issue this item is about (PAN-5684); read this, never the key prefix. */
  issueId?: string
  /** A Flywheel row's `<https://…>` target (PAN-5684). */
  target?: string
}

export interface SubjectResolution {
  answeredToolUseIds: ReadonlySet<string>
  dismissedSubjectIds: ReadonlySet<string>
  resolvedPlanToolUseIds: ReadonlySet<string>
  dismissedPlanSubjectIds: ReadonlySet<string>
}

export interface NeedsYouSources {
  subjects: readonly PendingInputSubject[]
  resolution: SubjectResolution
  derived: Readonly<Record<string, DerivedIssueState>>
  /** needsYouRows(needsYouTick(status)): the current run's tick, else the previous run's (PAN-5666); else []. */
  flywheelRows: readonly NeedsYouRow[]
  decisions: readonly Decision[]
  issueTitles: ReadonlyMap<string, string>
  projectOf: ProjectResolver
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

const DEFAULT_ISSUE_ASK = 'Waiting on your input'
const ISSUE_IDS_IN_TEXT = /\b[A-Z][A-Z0-9]+-\d+\b/g

/** Every distinct issue id in a Flywheel row's label, in order; the URL is never searched (PAN-5684 D3). */
export function flywheelRowIssueIds(row: Pick<NeedsYouRow, 'label'>): string[] {
  return [...new Set(row.label.match(ISSUE_IDS_IN_TEXT) ?? [])]
}

/** The Needs-you item key of a pending-input subject. */
export function pendingInputItemKey(subject: Pick<PendingInputSubject, 'issueId' | 'source' | 'agentId'>): string {
  const issueId = subject.issueId?.toUpperCase()
  if (issueId) return `issue:${issueId}`
  return subject.source === 'conversation' ? `conversation:${subject.agentId}` : `agent:${subject.agentId}`
}

/**
 * The Needs-you resolution rule: a subject with an AskUserQuestion or plan
 * payload stays while any payload is unanswered and undismissed; a subject with
 * no payload stays until its subject is dismissed.
 */
export function isSubjectUnresolved(subject: PendingInputSubject, resolution: SubjectResolution): boolean {
  const toolUseId = subject.pendingAskUserQuestion?.toolUseId
  const planToolUseId = subject.pendingProposedPlan?.toolUseId
  const auqResolved =
    !toolUseId || resolution.answeredToolUseIds.has(toolUseId) || resolution.dismissedSubjectIds.has(subject.agentId)
  const planResolved =
    !planToolUseId ||
    resolution.resolvedPlanToolUseIds.has(planToolUseId) ||
    resolution.dismissedPlanSubjectIds.has(subject.agentId)
  const hasPayload = Boolean(toolUseId || planToolUseId)
  return hasPayload ? !(auqResolved && planResolved) : !resolution.dismissedSubjectIds.has(subject.agentId)
}

function subjectAsk(subject: PendingInputSubject, resolution: SubjectResolution): string {
  const toolUseId = subject.pendingAskUserQuestion?.toolUseId
  const planToolUseId = subject.pendingProposedPlan?.toolUseId
  const auqOpen =
    !!toolUseId && !resolution.answeredToolUseIds.has(toolUseId) && !resolution.dismissedSubjectIds.has(subject.agentId)
  const planOpen =
    !!planToolUseId &&
    !resolution.resolvedPlanToolUseIds.has(planToolUseId) &&
    !resolution.dismissedPlanSubjectIds.has(subject.agentId)
  return (
    (auqOpen ? subject.pendingAskUserQuestion?.questions?.[0]?.question : undefined) ??
    (planOpen ? 'Plan awaiting your approval' : undefined) ??
    subject.permissionSummary ??
    describePendingInput(subject.kinds)
  )
}

/** D4: a conversation owner files under its own project, falling back to its issue; an agent owner files under its issue. */
function agentRequestProjectKey(request: NonNullable<Decision['agentRequest']>, projectOf: ProjectResolver): string | undefined {
  if (request.agentKind === 'conversation') {
    return projectOf.conversation(request.agentId) ?? (request.issueId ? projectOf.issue(request.issueId) : undefined)
  }
  return request.issueId ? projectOf.issue(request.issueId) : undefined
}

function agentRequestAsk(request: NonNullable<Decision['agentRequest']>): string {
  return request.kind === 'secret' ? `Secret requested: ${request.name}` : `Machine link requested: ${request.hint}`
}

/** Opens the Flywheel page's Status tab at the needs-you card for `rowKey`, or at the block. */
function openFlywheel(rowKey?: string): void {
  requestRevealNeedsYou(rowKey)
  window.history.pushState({}, '', '/flywheel')
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function buildNeedsYouItems(sources: NeedsYouSources, opts?: { projectKey?: string }): NeedsYouItem[] {
  const { resolution, issueTitles, projectOf } = sources
  const items = new Map<string, NeedsYouItem>()
  const issueTitle = (id: string): string => formatIssueRef(id, issueTitles.get(id)) ?? id
  const issueItem = (id: string, ask: string): NeedsYouItem => {
    const projectKey = projectOf.issue(id)
    return {
      key: `issue:${id}`,
      kind: 'issue',
      title: issueTitle(id),
      ask,
      open: () => navigateToIssue(id),
      issueId: id,
      ...(projectKey ? { projectKey } : {}),
    }
  }

  // (a) pending input
  for (const subject of sources.subjects) {
    if (!isSubjectUnresolved(subject, resolution)) continue
    const issueId = subject.issueId?.toUpperCase()
    const key = pendingInputItemKey(subject)
    if (items.has(key)) continue
    const projectKey = issueId
      ? projectOf.issue(issueId)
      : subject.source === 'conversation'
        ? projectOf.conversation(subject.agentId)
        : undefined
    items.set(key, {
      key,
      kind: 'pending-input',
      title: (issueId ? formatIssueRef(issueId, issueTitles.get(issueId)) : null) ?? subject.conversationTitle ?? subject.agentId,
      ask: subjectAsk(subject, resolution),
      open: () => openPendingInputSubject(subject),
      subject,
      ...(issueId ? { issueId } : {}),
      ...(subject.since ? { since: subject.since } : {}),
      ...(projectKey ? { projectKey } : {}),
    })
  }

  // (b) issue attention
  for (const [rawId, state] of Object.entries(sources.derived)) {
    if (state?.attention !== 'needs-you') continue
    const id = rawId.toUpperCase()
    if (!items.has(`issue:${id}`)) items.set(`issue:${id}`, issueItem(id, DEFAULT_ISSUE_ASK))
  }

  // (c) flywheel rows: one item per row, keyed by its text (PAN-5684 D1). A row naming an issue
  // replaces that issue's placeholder item (D2); lastTick.needsYou is never counted on its own.
  for (const row of sources.flywheelRows) {
    const key = `flywheel:${row.key}`
    if (items.has(key)) continue
    const issueId = flywheelRowIssueIds(row)[0]
    if (issueId) {
      const placeholder = items.get(`issue:${issueId}`)
      if (placeholder?.kind === 'issue' && placeholder.ask === DEFAULT_ISSUE_ASK) items.delete(`issue:${issueId}`)
    }
    // A malformed target (bad input upstream) is treated as absent (review finding).
    const target = row.target && isParsableNeedsYouTarget(row.target) ? row.target : undefined
    const projectKey = issueId ? projectOf.issue(issueId) : undefined
    items.set(key, {
      key,
      kind: 'flywheel',
      // Without the issue's title, the row's own text says more than its id (#6158).
      title: !issueId ? 'Flywheel' : issueTitles.has(issueId) ? issueTitle(issueId) : row.label,
      ask: row.label,
      // The row's card is where the user acts on it; the target stays a secondary link on surfaces.
      open: () => openFlywheel(row.key),
      ...(issueId ? { issueId } : {}),
      ...(target ? { target } : {}),
      ...(projectKey ? { projectKey } : {}),
    })
  }

  // (d) every decision that is not a pending-input subject already covered by (a)
  const subjectIds = new Set(sources.subjects.map((s) => `${s.source}:${s.agentId}`))
  for (const decision of sources.decisions) {
    if (!decision.remote && subjectIds.has(`${decision.source}:${decision.id}`)) continue
    const key = `decision:${decision.id}`
    if (items.has(key)) continue
    const request = decision.agentRequest
    const question = decision.agentQuestion
    // Only an id a project knows: a title may also hold names such as GPT-5 or UTF-8.
    const questionIssueId = question ? questionIssueIds(question).find((id) => projectOf.issue(id) !== undefined) : undefined
    const projectKey = request
      ? agentRequestProjectKey(request, projectOf)
      : question
        // The issue it is about, else the conversation that asked.
        ? (questionIssueId ? projectOf.issue(questionIssueId) : undefined) ?? (question.askerKind === 'conversation' ? projectOf.conversation(question.askerId) : undefined)
        : undefined
    items.set(key, {
      key,
      kind: 'decision',
      title: decision.label,
      ask: request ? agentRequestAsk(request) : question ? question.context : decision.permissionSummary ?? decision.pendingQuestionPrompt ?? describePendingInput(decision.kinds),
      // PAN-5803: the restart-recovery offer has no page; Open shows its dialog.
      // PAN-5856: the usage-limit hold has no subject page; its card lives in Activity.
      open: request
        ? () => openAgentRequestDialog(request.id)
        : question
          ? () => openAgentQuestionDialog(question.id)
        : decision.backendRestart
          ? () => useRestartRecoveryDialogStore.getState().openDialog()
          : decision.usageLimitHold
            ? openActivityFeed
            // PAN-6057: a near-limit row has no subject; Open shows the provider's usage details.
            : decision.planUsageAlert
              ? () => openPlanUsageDetails(decision.planUsageAlert!.provider)
              : () => navigateToDecisionSubject(decision),
      decision,
      ...(questionIssueId ? { issueId: questionIssueId } : {}),
      ...(decision.since ? { since: decision.since } : {}),
      ...(projectKey ? { projectKey } : {}),
    })
  }

  const all = [...items.values()]
  const kept = opts?.projectKey ? all.filter((item) => item.projectKey === opts.projectKey) : all
  // Items with a `since` first, oldest first; then the rest in insertion order.
  const dated = kept.filter((item) => item.since).sort((a, b) => (a.since as string).localeCompare(b.since as string))
  return [...dated, ...kept.filter((item) => !item.since)]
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

/** The needs-you items from the shared pending-input, store, flywheel and decision sources. */
export function useNeedsYouItems(opts?: { projectKey?: string }): NeedsYouItem[] {
  const subjects = usePendingInputSubjects()
  const decisions = useDecisions()
  const answeredToolUseIds = useAskUserQuestionUiStore((s) => s.answeredToolUseIds)
  const dismissedSubjectIds = useAskUserQuestionUiStore((s) => s.dismissedSubjectIds)
  const resolvedPlanToolUseIds = useAskUserQuestionUiStore((s) => s.resolvedPlanToolUseIds)
  const dismissedPlanSubjectIds = useAskUserQuestionUiStore((s) => s.dismissedPlanSubjectIds)
  const derived = useDashboardStore((s) => s.derivedIssueStateByIssueId)
  const issues = useDashboardStore(selectIssues)
  const projectOf = useProjectResolver()
  const projectKey = opts?.projectKey

  const issueTitles = useMemo(() => issueTitleMap(issues), [issues])
  const flywheelRows = useFlywheelNeedsYouRows()

  return useMemo(
    () =>
      buildNeedsYouItems(
        {
          subjects,
          resolution: { answeredToolUseIds, dismissedSubjectIds, resolvedPlanToolUseIds, dismissedPlanSubjectIds },
          derived,
          flywheelRows,
          decisions,
          issueTitles,
          projectOf,
        },
        { projectKey },
      ),
    [
      subjects,
      answeredToolUseIds,
      dismissedSubjectIds,
      resolvedPlanToolUseIds,
      dismissedPlanSubjectIds,
      derived,
      flywheelRows,
      decisions,
      issueTitles,
      projectOf,
      projectKey,
    ],
  )
}

export interface ProjectNeedsYou {
  /** Items filed under the project, in the shared order. */
  here: NeedsYouItem[]
  /** Every other item in the top bar's count: another project's, or no project's. */
  outside: number
}

/** PAN-6898: the shared list split by project, so `here.length + outside` is always the top bar's number. */
export function splitNeedsYouByProject(items: readonly NeedsYouItem[], projectKey: string | undefined): ProjectNeedsYou {
  if (!projectKey) return { here: [], outside: 0 }
  const here = items.filter((item) => item.projectKey === projectKey)
  return { here, outside: items.length - here.length }
}

export function useNeedsYouByProject(projectKey: string | undefined): ProjectNeedsYou {
  return splitNeedsYouByProject(useNeedsYouItems(), projectKey)
}
