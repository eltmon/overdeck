/**
 * The sentence at the top of an issue: the headline and what follows, both from
 * `issueStateWords` (PAN-8028). Detailed pipeline state lives in the pipeline
 * band and right rail; this surface sits beside the single state badge.
 */

import { useIssueStanding } from '../../CommandDeck/useIssueStanding'
import { isWaiting, questionIssueIds, useAgentQuestionFeed } from '../../../lib/agentQuestions'
import { flywheelRowIssueIds, useFlywheelNeedsYouRows } from '../../../lib/selectors/needsYou'
import { issueStateWords, NOTHING_NEEDS_YOU, type IssueStateWordsInput } from '../../../lib/issueStateWords'
import { isClosedIssue } from '../../../lib/pipeline-state'
import { issueByIdentifier } from '../../../lib/selectors/issueIndex'
import { taskStatusRollup } from '../../../lib/taskStatus'
import { useDashboardStore, useDerivedIssueState } from '../../../lib/store'
import { useSharedTick } from '../../../lib/useSharedTick'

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
  /** The words name what a person has to do. */
  needsYou: boolean
}

const QUESTION = 'A question is waiting for you.'

/** The table's headline and sentence, or nothing while nobody knows the state. Exported for tests. */
export function deriveNarrative({ derived, issue, standing, workRunning, now, asked = false }: Omit<IssueStateWordsInput, 'agentLive'> & {
  workRunning: boolean
  /** The Flywheel or an agent asks the operator something about this issue; the question shows above (#5661). */
  asked?: boolean
}): NarrativeModel {
  // PAN-7425: without a state, or while nobody knows whether the issue has a pull request, no phase is named.
  const finished = derived?.state === 'closed' || derived?.state === 'merged' || (issue !== undefined && isClosedIssue(issue))
  const known = workRunning || finished || derived?.operatorPush !== undefined || (derived !== undefined && derived.prUnknown !== true)
  if (!known) return { headline: '', next: '', needsYou: false }
  // Without a running work agent the state decides whether another agent is live.
  const words = issueStateWords({ derived, issue, standing, now, ...(workRunning ? { agentLive: true } : {}) })
  return {
    headline: words.headline,
    next: asked ? `${words.sentence.replace(NOTHING_NEEDS_YOU, '').trim()} ${QUESTION}`.trim() : words.sentence,
    needsYou: words.needsYou === true,
  }
}

export function StatusNarrative({ issueId, workRunning, showNext = false, part = 'headline' }: {
  issueId: string
  workRunning: boolean
  /** Also render the next step as text under the headline. */
  showNext?: boolean
  /**
   * PAN-6327: 'next' renders only the next-step sentence. The issue header
   * shows the headline on every tab, so the Overview Status section shows only
   * what comes next and the headline appears once.
   */
  part?: 'headline' | 'next'
}) {
  const derived = useDerivedIssueState(issueId)
  const issue = useDashboardStore((s) => issueByIdentifier(s.issuesRaw, issueId))
  const standing = useIssueStanding(issueId)

  const now = useSharedTick()
  const id = issueId.toUpperCase()
  const { questions } = useAgentQuestionFeed({ poll: false })
  const flywheelRows = useFlywheelNeedsYouRows({ poll: false })
  const asked = questions.some((question) => isWaiting(question) && questionIssueIds(question).includes(id)) || flywheelRows.some((flywheelRow) => flywheelRowIssueIds(flywheelRow).includes(id))

  const model = deriveNarrative({ derived, issue, standing, workRunning, now: now.getTime(), asked })

  // PAN-7434: the Overview Status section has a heading, so it never has nothing under it.
  if (!model.headline && part !== 'next') return null

  const nextLine = <span data-testid="status-narrative-next" className="mt-[2px] block text-[12px] text-muted-foreground">{model.headline ? model.next : 'Checking where this issue stands.'}</span>
  if (part === 'next') return nextLine

  const headline = (
    <span
      data-testid="status-narrative"
      data-section="StatusNarrative"
      className={`min-w-0 text-[12.5px] ${model.needsYou ? 'text-state-needs-you' : 'text-muted-foreground'}`}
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
