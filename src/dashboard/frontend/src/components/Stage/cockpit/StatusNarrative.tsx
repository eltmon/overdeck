/**
 * The cockpit header's one-sentence phase narrative. Detailed pipeline state
 * lives in the pipeline band and right rail; this surface stays plain-language
 * and sits beside the single phase badge.
 */

import {
  useIssueCheckRunsQuery,
  type IssueCheckRunsResponse,
} from '../../CommandDeck/ZoneCOverviewTabs/queries'
import type { IssueStanding } from '../../CommandDeck/issueStanding'
import { useIssueStanding } from '../../CommandDeck/useIssueStanding'
import { usePlanQuery } from '../../xbrief/usePlanQuery'
import { isWaiting, questionIssueIds, useAgentQuestionFeed } from '../../../lib/agentQuestions'
import { flywheelRowIssueIds, useFlywheelNeedsYouRows } from '../../../lib/selectors/needsYou'
import { issueStateWords, PLANNED_NOT_STARTED } from '../../../lib/issueStateWords'
import { isClosedIssue } from '../../../lib/pipeline-state'
import { taskStatusRollup } from '../../../lib/taskStatus'
import { useDashboardStore, useDerivedIssueState } from '../../../lib/store'
import { ticketStatusText } from '../../../lib/ticketStatus'
import { useSharedTick } from '../../../lib/useSharedTick'
import type { DerivedIssueState, Issue } from '../../../types'

export interface PlanCounts { done: number; total: number }

/**
 * PAN-5928: done/total via taskStatusBucket (completed AND cancelled count as
 * done), the same bucket the Tasks chip and drawer list use — not just the
 * inline 'completed' filter this and HappenedFeed each had their own copy of.
 */
export function planCountsOf(items: ReadonlyArray<{ status?: string }>): PlanCounts | undefined {
  if (items.length === 0) return undefined
  const rollup = taskStatusRollup(items)
  return { done: rollup.done, total: rollup.total }
}

export interface NarrativeModel {
  headline: string
  next: string
  needsYou: boolean
}

const PLAN_WAITS = 'The plan is ready; work begins when it’s picked up.'
const CREW_FIXES = 'The crew fixes the checks before anything ships.'
/** What follows the review states whose words alone decide it. */
const REVIEW_NEXT: Record<string, string> = {
  'Changes requested': 'The crew is addressing them, then review runs again.',
  'In review again': 'If it passes, it lines up to ship.',
  'Approved, a test failed': CREW_FIXES,
  'Approved, conflicts with main': 'It can merge after the conflict is gone.',
  'Approved, waits for the merge': 'Its tests passed. The merge comes next.',
}

/** Pure narrative derivation — exported for tests. */
export function deriveNarrative(args: {
  hasPlan: boolean
  issue: DerivedIssueState | undefined
  ci: IssueCheckRunsResponse | undefined
  plan: PlanCounts | undefined
  workRunning: boolean
  trackerClosed?: boolean
  /** The clock a merged issue's closing time is read against (PAN-7452). */
  now?: number
  /** The Flywheel or an agent asks the operator something about this issue; the question shows above (#5661). */
  asked?: boolean
  /** Which conversation builds the issue, or since when nobody does (PAN-7562). An agent of its own wins. */
  standing?: IssueStanding | null
}): NarrativeModel {
  const { hasPlan, issue, ci, plan, workRunning, trackerClosed, now, asked = false, standing } = args
  const summary = ci?.summary
  const ciFailing = Boolean(summary && (summary.failed || summary.cancelled))
  const progress = plan && plan.total > 0 ? `${plan.done} of ${plan.total} tasks done` : undefined

  // Nobody works on it, so "Nothing needs you yet" would be wrong: somebody has to answer it or go on with it.
  const waitsFor = workRunning || !standing || standing.kind === 'building' || standing.kind === 'planning' ? null
    : standing.kind === 'waiting' ? standing.title : 'Start an agent or a conversation to go on.'
  const waitingModel = (words: string, reason: string): NarrativeModel =>
    ({ headline: words, next: asked ? `${reason} A question is waiting for you.` : reason, needsYou: asked })

  // PAN-7616: from the review on, the headline has the words of the issue lists.
  const words = issueStateWords({ derived: issue, standing: null, now: now ?? Date.now() })
  let headline: string
  let next: string
  let needsYou = false
  // PAN-7425: without a state, or while nobody knows whether the issue has a pull request, no phase is named.
  const unknown = !workRunning && (issue === undefined || issue.prUnknown === true)

  if (issue?.state === 'closed' || trackerClosed === true) {
    const pr = issue?.pr
    if (pr?.merged) return { headline: 'Shipped — this change is on main', next: 'The issue is closed. Nothing needs you.', needsYou: false }
    if (pr) return {
      headline: `Closed, but pull request #${pr.number} is still open — close or merge it`,
      next: 'The issue is closed but its pull request is still open. Close the pull request, or merge it if the change is still wanted.',
      needsYou: true,
    }
    return { headline: 'Closed', next: 'This issue is closed. Nothing needs you.', needsYou: false }
  } else if (issue?.state === 'merged') {
    // PAN-7108: a kept ticket's own status, not the issue's — Overdeck never
    // writes it, so this sub-case returns its exact text, skipping the
    // generic "Nothing needs you yet." suffix below.
    if (issue.ticket) {
      return {
        headline: words.text,
        next: issue.ticket.closedOut
          ? `The ticket is ${ticketStatusText(issue.ticket)}. Nothing needs you.`
          : `The ticket is ${ticketStatusText(issue.ticket)}. Close out cleans up the workspace and leaves the ticket alone.`,
        needsYou: false,
      }
    }
    return {
      headline: words.text,
      next: `${words.title}${asked ? ' A question is waiting for you.' : ''}`,
      needsYou: words.needsYou === true || asked,
    }
  } else if (issue?.mergedSlice && !workRunning && issue.state !== 'working') {
    // PAN-5279: an open epic between slices. One slice is on main; the epic is not.
    headline = progress
      ? `Slice merged (#${issue.mergedSlice.number}) — ${progress}`
      : `Slice merged (#${issue.mergedSlice.number}) — more slices to land`
    next = 'This epic ships in slices; the next slice starts when it’s picked up.'
  } else if (issue?.operatorPush) {
    // PAN-7128: push_policy is operator; the next move is the operator's push or pull request.
    headline = words.text
    next = issue.operatorPush.fix
    needsYou = true
  } else if (issue?.state === 'ready') {
    headline = words.text
    next = 'Waiting on you: press Merge when you want it on main.'
    needsYou = true
  } else if (issue?.state === 'changes-requested') {
    headline = words.text
    next = REVIEW_NEXT[words.text] ?? REVIEW_NEXT['Changes requested']!
  } else if (unknown) {
    return { headline: '', next: '', needsYou: asked }
  } else if (issue?.state === 'in-review' && issue.prOutsidePipeline) {
    // PAN-6824: the PR is open, but no pipeline workspace ever picked it up.
    headline = words.text
    next = issue.prOutsidePipeline.workingConversation
      ? 'Review starts after the conversation finishes and requests it.'
      : 'Waiting on you: request a review to start it.'
    needsYou = !issue.prOutsidePipeline.workingConversation
  } else if (issue?.state === 'in-review') {
    headline = words.text
    if (ciFailing && waitsFor) return waitingModel(headline, waitsFor)
    next = ciFailing ? CREW_FIXES : REVIEW_NEXT[headline] ?? (issue.pr?.approvedAtHead ? 'It can merge when its last checks pass.' : 'If it passes, it lines up to ship.')
  } else if (ciFailing) {
    headline = `Automated checks are failing (${summary!.passed}/${summary!.total} passing)`
    if (waitsFor) return waitingModel(headline, waitsFor)
    next = CREW_FIXES
  } else if (standing?.kind === 'planning' && !workRunning) {
    headline = standing.text
    next = 'A plan gets written before any code.'
  } else if (standing && !workRunning) {
    headline = standing.text
    if (waitsFor) return waitingModel(headline, waitsFor)
    next = 'Up next: the reviewer checks the finished work.'
  } else if (issue?.state === 'planned' && !workRunning) {
    // PAN-8011: open tasks of a plan are no work, and a missing plan file is no planning.
    headline = PLANNED_NOT_STARTED
    next = PLAN_WAITS
  } else if (workRunning || (plan && plan.total > 0 && plan.done < plan.total)) {
    headline = progress ? `The crew is writing code — ${progress}` : 'The crew is writing code'
    next = 'Up next: the reviewer checks the finished work.'
  } else if (!hasPlan) {
    headline = 'Planning what to build'
    next = 'A plan gets written before any code.'
  } else {
    headline = 'Waiting to start'
    next = PLAN_WAITS
  }
  if (!needsYou) next = asked ? `${next} A question is waiting for you.` : `${next} Nothing needs you yet.`
  return { headline, next, needsYou: needsYou || asked }
}

export function StatusNarrative({ issueId, workRunning, hasPlan, showNext = false, part = 'headline' }: {
  issueId: string
  workRunning: boolean
  hasPlan: boolean
  /** Also render the next step as text under the headline. */
  showNext?: boolean
  /**
   * PAN-6327: 'next' renders only the next-step sentence. The issue header
   * shows the headline on every tab, so the Overview Status section shows only
   * what comes next and the headline appears once.
   */
  part?: 'headline' | 'next'
}) {
  const issue = useDerivedIssueState(issueId)
  const row = useDashboardStore((s) => (s.issuesRaw as Issue[]).find((i) => i.identifier.toLowerCase() === issueId.toLowerCase()))
  const trackerClosed = row ? isClosedIssue(row) : false
  const ci = useIssueCheckRunsQuery(issueId)
  const plan = usePlanQuery(issueId)
  const standing = useIssueStanding(issueId)
  const items = plan.data?.plan?.items ?? []
  const counts = planCountsOf(items)

  const now = useSharedTick()
  const id = issueId.toUpperCase()
  const { questions } = useAgentQuestionFeed({ poll: false })
  const flywheelRows = useFlywheelNeedsYouRows({ poll: false })
  const asked = questions.some((question) => isWaiting(question) && questionIssueIds(question).includes(id)) || flywheelRows.some((flywheelRow) => flywheelRowIssueIds(flywheelRow).includes(id))

  const model = deriveNarrative({ hasPlan, issue, ci: ci.data, plan: counts, workRunning, trackerClosed, now: now.getTime(), asked, standing })

  // PAN-7434: the Overview Status section has a heading, so it never has nothing under it.
  if (!model.headline && part !== 'next') return null

  const nextLine = <span data-testid="status-narrative-next" className="mt-[2px] block text-[12px] text-muted-foreground">{model.headline ? model.next : 'Checking where this issue stands.'}</span>
  if (part === 'next') return nextLine

  const heldForYou = issue?.state === 'merged' && !trackerClosed && issue.closeOut?.needsYou === true
  const headline = (
    <span
      data-testid="status-narrative"
      data-section="StatusNarrative"
      className={`min-w-0 text-[12.5px] ${heldForYou ? 'text-state-needs-you' : 'text-muted-foreground'}`}
      title={model.next}
    >
      {model.headline}
    </span>
  )
  if (!showNext) return headline
  return (
    <>
      {headline}
      {nextLine}
    </>
  )
}

export default StatusNarrative
