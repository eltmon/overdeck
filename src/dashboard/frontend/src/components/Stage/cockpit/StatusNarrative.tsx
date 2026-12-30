/**
 * The sentence at the top of an issue: the headline and what follows, both from
 * `issueStateWords` (PAN-8028). `IssueTopBand` renders them.
 */

import { useIssueStanding } from '../../CommandDeck/useIssueStanding'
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
  /** A question about this issue waits for the operator; its card shows below (#5661). */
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
    // The words of an issue that needs the operator already say what waits.
    next: asked && !words.needsYou ? `${words.sentence.replace(NOTHING_NEEDS_YOU, '').trim()} ${QUESTION}`.trim() : words.sentence,
    needsYou: words.needsYou === true,
  }
}

/** The sentence of one issue, for the band at its top (PAN-8026). */
export function useIssueNarrative(issueId: string, workRunning: boolean, asked = false): NarrativeModel {
  const derived = useDerivedIssueState(issueId)
  const issue = useDashboardStore((s) => issueByIdentifier(s.issuesRaw, issueId))
  const standing = useIssueStanding(issueId)
  const now = useSharedTick()
  return deriveNarrative({ derived, issue, standing, workRunning, now: now.getTime(), asked })
}
