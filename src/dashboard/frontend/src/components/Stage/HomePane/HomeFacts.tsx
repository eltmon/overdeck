import { countNeedsYou, pullRequestsLandedBy } from '@overdeck/contracts'
import { keptWords, SCAN_WORDS, type ProjectScanGap } from '../../CommandDeck/projectScan'
import type { ReactNode } from 'react'
import type { ProjectChanges, ProjectCommit } from '@overdeck/contracts'
import type { ProjectNeedsYouGap } from '../../../lib/needsYouPush'
import type { GapAge } from '../../../lib/projectFreshness'
import { useMoneyFormat } from '../../../lib/displayCurrency'
import type { AgentsWorking, WorkingRole } from '../../../lib/selectors/agentsWorking'
import type { ProjectNeedsYou } from '../../../lib/selectors/needsYou'
import { Money } from '../../shared/Money'
import { isBookkeepingCommit } from './bookkeepingCommits'
import styles from './home.module.css'

/** The API returns at most this many commits (MAX_PROJECT_COMMITS). */
const COMMIT_CAP = 500

export function landedSummary(commits: readonly ProjectCommit[]): { count: number; viaPrs: number; capped: boolean } {
  const work = commits.filter((commit) => !isBookkeepingCommit(commit))
  return {
    count: work.length,
    viaPrs: work.filter((commit) => pullRequestsLandedBy(commit.subject).length > 0).length,
    // The read stops at the cap, so the filtered count is then a lower bound (D-2).
    capped: commits.length >= COMMIT_CAP,
  }
}

const ROLE_WORDS: ReadonlyArray<[WorkingRole, (n: number) => string]> = [
  ['planning', (n) => `${n} planning`],
  ['building', (n) => `${n} building`],
  ['review', (n) => `${n} reviewing`],
  ['test', (n) => `${n} testing`],
  ['conversation', (n) => `${n} ${n === 1 ? 'conversation' : 'conversations'}`],
  ['other', (n) => `${n} other`],
]

function agentsSub(agents: AgentsWorking): string {
  const parts = ROLE_WORDS.filter(([role]) => (agents.byRole[role] ?? 0) > 0).map(([role, word]) => word(agents.byRole[role]))
  return agents.count === 0 || parts.length === 0 ? 'none right now' : parts.join(' · ')
}

function inReviewSub(prNumbers: readonly number[]): string {
  if (prNumbers.length === 0) return '—'
  if (prNumbers.length <= 2) return prNumbers.map((n) => `#${n}`).join(', ')
  return `${prNumbers.length} PRs`
}

export interface HomeFactsProps {
  agents: AgentsWorking
  needsYou: ProjectNeedsYou
  /** Why `needsYou` may miss some: the project's issue states are not known yet (PAN-7255), or a source of the list is missing (PAN-7795). */
  needsYouGap?: ProjectNeedsYouGap
  /** PAN-7795: a source of the list is missing, and it can hide items of any project, also when `needsYouGap` names the project's own gap. */
  sourceMissing?: boolean
  /** `scan` (PAN-7251): the project's issues are not all known, so a zero must not be shown. "–" (PAN-8285): the lane has only blank places. */
  inReview: { count: number | '–'; prNumbers: number[]; scan?: ProjectScanGap; keptAt?: string }
  /** PAN-7680: the project was not checked lately, so no zero from its data may stand without this age. */
  gap?: GapAge | null
  changes: { data?: ProjectChanges; isLoading: boolean; isError: boolean }
  spend: { week: number; today: number } | null
  /** No issue prefix is known, so spend cannot be scoped to the project. */
  spendUnavailable: boolean
  /** The spend read failed or timed out (PAN-5370): show "–", even over stale data, as Landed does. */
  spendError: boolean
  onAgents: () => void
  onNeedsYou: () => void
  onInReview: () => void
  onLanded: () => void
  onSpend: () => void
}

type ValueColor = 'text-foreground' | 'text-muted-foreground' | 'text-state-needs-you' | 'text-signal-cost-foreground'

interface FactProps {
  label: string
  value: ReactNode
  /** The value in words, when `value` is not a plain string or number. */
  valueText?: string
  word: string
  caption: string
  /** The visible caption, when it is not plain text. */
  captionNode?: ReactNode
  /** The caption in the tooltip and accessible name, when it says more than the visible one. */
  detail?: string
  dotClass?: string
  color: ValueColor
  onClick: () => void
}

function Fact({ label, value, valueText = String(value), word, caption, captionNode, detail, dotClass, color, onClick }: FactProps) {
  // The shown words stand in the name as one run: "2 need you, and 3 outside this project" (PAN-8428).
  const text = `${label}: ${valueText} ${word}${caption.startsWith('and ') ? ',' : '.'} ${detail ?? caption}`
  return (
    <button type="button" onClick={onClick} data-fact={label} aria-label={text} title={text} className={styles.fact}>
      <span className={styles.factLine}>
        {dotClass && <span aria-hidden className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${dotClass}`} />}
        <b data-fact-value className={color}>{value}</b>{' '}
        {word}
      </span>{' '}
      <span data-fact-sub className={styles.factSub}>{captionNode ?? caption}</span>
    </button>
  )
}

const zeroMuted = (count: number): ValueColor => (count > 0 ? 'text-foreground' : 'text-muted-foreground')

const ageWords = (gap: HomeFactsProps['gap']): string | null => gap ? gap.failed ? 'could not be checked' : gap.checked : null

const GAP_CAPTIONS: Readonly<Record<ProjectNeedsYouGap, string>> = {
  waiting: 'not complete, still being read',
  failed: 'not complete, could not be read',
  reading: 'still being read',
  partial: 'not complete, not everything could be read',
}

/** PAN-7795: the quiet band stays while the sources are read; the full facts for a second would be a jump. */
const QUIET_GAPS: Partial<Record<ProjectNeedsYouGap, string>> = {
  reading: 'still reading what needs you here',
  partial: 'not everything that needs you here could be read',
}

function needsYouFact({ here, outside }: ProjectNeedsYou, gap: HomeFactsProps['needsYouGap'], sourceMissing: boolean, age: string | null): Omit<FactProps, 'label' | 'onClick'> {
  const count = countNeedsYou(here)
  const elsewhere = `${outside}${sourceMissing ? '+' : ''} outside this project`
  const missing = gap && GAP_CAPTIONS[gap]
  if (gap === 'reading') return { value: '–', word: 'need you', caption: GAP_CAPTIONS.reading, color: 'text-muted-foreground' }
  // PAN-7255: "+" says that there may be more; a zero is shown only when it is complete.
  if (here.length === 0) {
    return {
      value: missing ? '–' : 0,
      word: 'need you',
      caption: missing ?? age ?? (outside > 0 ? elsewhere : 'nothing waiting'),
      detail: !missing && age && outside > 0 ? `${age}, and ${elsewhere}` : undefined,
      color: 'text-muted-foreground',
    }
  }
  const { ask } = here[0]!
  return {
    value: missing ? `${count}+` : count,
    word: count === 1 && !missing ? 'needs you' : 'need you',
    caption: outside > 0 ? `and ${elsewhere}` : ask,
    detail: outside > 0 ? `and ${elsewhere}. ${ask}` : ask,
    dotClass: 'bg-state-needs-you',
    color: 'text-state-needs-you',
  }
}

function landedFact({ data, isError }: HomeFactsProps['changes'], isOld: boolean): Omit<FactProps, 'label' | 'onClick'> {
  if (isError) return { value: '–', word: 'landed', caption: 'unavailable', color: 'text-muted-foreground' }
  if (!data) return { value: '…', word: 'landed', caption: 'this week', color: 'text-muted-foreground' }
  const { count, viaPrs, capped } = landedSummary(data.commits)
  return {
    value: capped ? `${count}+` : String(count),
    word: 'landed',
    // The commits come from the last fetched copy of the branch.
    caption: viaPrs > 0 ? `this week · ${viaPrs} via PRs` : isOld && count === 0 ? 'in the local copy' : 'this week',
    color: zeroMuted(count),
  }
}

/**
 * Nothing is happening here. Spend never decides it: that read can take 20 s,
 * and the band must not switch layout when it arrives (D-6).
 */
function isQuiet({ agents, needsYou, inReview, changes }: Pick<HomeFactsProps, 'agents' | 'needsYou' | 'inReview' | 'changes'>): boolean {
  if (agents.count > 0 || needsYou.here.length > 0 || inReview.count !== 0 || inReview.scan) return false
  if (changes.isError || !changes.data) return false
  const { count, capped } = landedSummary(changes.data.commits)
  return count === 0 && !capped
}

function QuietPart({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return <button type="button" data-fact={label} onClick={onClick}>{children}</button>
}

/**
 * The project Home facts (PAN-5294 G-D10, PAN-6898). Pure: ProjectHome passes
 * the shared selectors' results (the same counts the project switcher and the
 * Needs you panel show) and the Home data hooks' answers. A quiet project gets
 * one sentence in place of five zeros.
 */
export function HomeFacts({
  agents,
  needsYou,
  needsYouGap,
  sourceMissing = false,
  inReview,
  gap,
  changes,
  spend,
  spendUnavailable,
  spendError,
  onAgents,
  onNeedsYou,
  onInReview,
  onLanded,
  onSpend,
}: HomeFactsProps) {
  const { formatCost } = useMoneyFormat()
  const money = (usd: number) => formatCost(usd, { mode: 'compact' })

  const age = ageWords(gap)

  const quietGap = needsYouGap && QUIET_GAPS[needsYouGap]
  if ((!needsYouGap || quietGap) && !gap && isQuiet({ agents, needsYou, inReview, changes })) {
    return (
      <p role="group" aria-label="Project facts" className={styles.quiet}>
        All quiet: <QuietPart label="Agents working" onClick={onAgents}>no agents working</QuietPart>,{' '}
        <QuietPart label="Needs you" onClick={onNeedsYou}>
          {quietGap ?? (needsYou.outside > 0 ? `nothing needs you here (${needsYou.outside} outside this project)` : 'nothing needs you here')}
        </QuietPart>
        , <QuietPart label="In review" onClick={onInReview}>nothing in review</QuietPart>,{' '}
        <QuietPart label="Landed this week" onClick={onLanded}>nothing landed this week</QuietPart>,{' '}
        <QuietPart label="Spend this week" onClick={onSpend}>
          {spendUnavailable ? 'spend unknown'
            : spendError ? 'spend could not be read'
            : spend ? <><Money usd={spend.week} mode="compact" className="text-signal-cost-foreground" /> spent</>
            : 'spend is loading'}
        </QuietPart>
        {spendUnavailable ? ' until the project has an issue prefix.' : '.'}
      </p>
    )
  }

  const spendFact: Omit<FactProps, 'label' | 'onClick'> = spendUnavailable || spendError
    ? { value: '–', word: 'spent', caption: spendUnavailable ? 'needs an issue prefix' : 'could not be read', color: 'text-muted-foreground' }
    : spend
      ? {
          value: <Money usd={spend.week} mode="compact" />,
          valueText: money(spend.week),
          word: 'spent',
          caption: `this week · ${money(spend.today)} today`,
          captionNode: <>this week · <Money usd={spend.today} mode="compact" /> today</>,
          color: 'text-signal-cost-foreground',
        }
      : { value: '…', word: 'spent', caption: 'this week', color: 'text-muted-foreground' }

  return (
    <div role="group" aria-label="Project facts" className={styles.facts}>
      <Fact
        label="Agents working"
        value={agents.count}
        word="working"
        caption={agentsSub(agents)}
        dotClass={agents.count > 0 ? 'bg-state-live' : undefined}
        color={zeroMuted(agents.count)}
        onClick={onAgents}
      />
      <Fact label="Needs you" {...needsYouFact(needsYou, needsYouGap, sourceMissing, age)} onClick={onNeedsYou} />
      <Fact
        label="In review"
        value={inReview.count === 0 && inReview.scan && !inReview.keptAt ? '–' : inReview.count}
        word="in review"
        caption={inReview.scan && inReview.keptAt ? keptWords(inReview.scan, inReview.keptAt) : inReview.count === 0 && inReview.scan ? SCAN_WORDS[inReview.scan].short : inReview.count === 0 && age ? age : inReviewSub(inReview.prNumbers)}
        color={zeroMuted(inReview.count === '–' ? 0 : inReview.count)}
        onClick={onInReview}
      />
      <Fact label="Landed this week" {...landedFact(changes, Boolean(gap))} onClick={onLanded} />
      <Fact label="Spend this week" {...spendFact} onClick={onSpend} />
    </div>
  )
}
