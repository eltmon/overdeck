/**
 * The option rules of the Start an issue dialog (PAN-6887): which issues the
 * search lists, what each row says, and what choosing it does. Pure, so every
 * rule is tested without rendering.
 */
import { isEpicIssue } from '../../../lib/epicIssue'
import { issueMatches } from '../../../lib/issueSearch'
import type { DerivedIssueState, Issue } from '../../../types'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/feature-types'

export type IssueRowState = 'planned' | 'not planned' | 'in progress' | 'in review'
/** `open` shows the issue, `start` starts its agent, `plan` opens the plan dialog. */
export type IssueOutcome = 'open' | 'start' | 'plan'

export interface IssueOption {
  issueId: string
  title: string
  /** Null when nothing is known about the issue, or when it is closed. */
  state: IssueRowState | null
  outcome: IssueOutcome
  /** False for a typed ID the dashboard holds no issue for. */
  loaded: boolean
}

const MAX_OPTIONS = 50
const NOT_LOADED_TITLE = 'Not in the loaded list'
/** Rally IDs have no hyphen (`US123`); see `parseIssueId` in src/lib/issue-id.ts. */
const RALLY_PREFIXES = new Set(['F', 'US', 'DE', 'TA', 'TC'])
// The server also sends `verifying_on_main`, which the CanonicalState type does not list.
const CLOSED_CANONICAL = new Set<string | undefined>(['done', 'canceled', 'verifying_on_main'])

/** The issue ID in `text`, or null when it is not an ID of this project: `GPT-5` is text unless GPT is a prefix. */
export function parseProjectIssueId(text: string, prefixes: readonly string[]): string | null {
  const match = /^([A-Za-z]+)(-?)(\d+)$/.exec(text.trim())
  if (!match) return null
  const prefix = match[1]!.toUpperCase()
  if (!prefixes.some((known) => known.toUpperCase() === prefix)) return null
  return `${prefix}${match[2] === '' && RALLY_PREFIXES.has(prefix) ? '' : '-'}${match[3]}`
}

/** The same key for `PAN-12`, `pan-12` and `PAN12`. */
const keyOf = (issueId: string) => issueId.toUpperCase().replace('-', '')

interface Classified {
  state: IssueRowState | null
  outcome: IssueOutcome
  /** Listed when the query is empty. */
  startable: boolean
  closed: boolean
}

const IN_REVIEW: Classified = { state: 'in review', outcome: 'open', startable: false, closed: false }
const IN_PROGRESS: Classified = { state: 'in progress', outcome: 'open', startable: false, closed: false }
const PLANNED: Classified = { state: 'planned', outcome: 'start', startable: true, closed: false }
const NOT_PLANNED: Classified = { state: 'not planned', outcome: 'plan', startable: true, closed: false }

/** The first matching rule wins. An issue with an active agent is always opened, never started again. */
function classify(derived: DerivedIssueState['state'] | undefined, issue: Issue | undefined, active: boolean): Classified {
  const canonical: string | undefined = issue?.state
  if (derived === 'merged' || derived === 'closed' || CLOSED_CANONICAL.has(canonical)) {
    return { state: null, outcome: 'open', startable: false, closed: true }
  }
  if (derived === 'in-review' || derived === 'changes-requested' || derived === 'ready') return IN_REVIEW
  if (active || derived === 'working') return IN_PROGRESS
  if (derived === 'planned') return PLANNED
  if (derived === 'parked') return { ...(issue?.hasPlan ? PLANNED : NOT_PLANNED), startable: false }
  if (derived === undefined && canonical === 'in_review') return IN_REVIEW
  if (derived === undefined && canonical === 'in_progress') return IN_PROGRESS
  return NOT_PLANNED
}

interface Candidate { issueId: string; title: string; createdAt: number; classified: Classified }

const numberOf = (issueId: string) => Number(/\d+$/.exec(issueId)?.[0] ?? -1)
const newestFirst = (a: Candidate, b: Candidate) => b.createdAt - a.createdAt || numberOf(b.issueId) - numberOf(a.issueId)
const toOption = ({ issueId, title, classified }: Candidate): IssueOption => (
  { issueId, title, state: classified.state, outcome: classified.outcome, loaded: true }
)

export function buildIssueOptions({ query, prefixes, issues, features, derivedById, activeIssueIds, isElsewhere }: {
  query: string
  prefixes: readonly string[]
  issues: readonly Issue[]
  /** The project's tree features: they keep an issue the store's list leaves out. */
  features: readonly ProjectFeature[]
  derivedById: Record<string, DerivedIssueState>
  /** Upper-case IDs of the issues with an active agent. */
  activeIssueIds: ReadonlySet<string>
  /** A ticket that another project is the home of: listed only for its exact ID (PAN-7807). */
  isElsewhere?: (issueId: string) => boolean
}): { options: IssueOption[]; hidden: number } {
  const classifyId = (issueId: string, issue: Issue | undefined, title = issue?.title): Classified => {
    const classified = classify(
      (derivedById[issueId] ?? derivedById[issueId.toUpperCase()] ?? derivedById[issueId.toLowerCase()])?.state,
      issue,
      activeIssueIds.has(issueId.toUpperCase()),
    )
    // An epic is never started, its child issues are (PAN-8078).
    return classified.outcome !== 'open' && isEpicIssue(title, issue?.labels) ? { ...classified, outcome: 'open', startable: false } : classified
  }

  const candidates = new Map<string, Candidate>()
  const add = (issueId: string, title: string, issue?: Issue) => {
    const key = keyOf(issueId)
    if (candidates.has(key) || parseProjectIssueId(issueId, prefixes) === null) return
    candidates.set(key, { issueId, title, createdAt: Date.parse(issue?.createdAt ?? '') || 0, classified: classifyId(issueId, issue, title) })
  }
  for (const issue of issues) add(issue.identifier, issue.title, issue)
  for (const feature of features) add(feature.issueId, feature.title)

  const needle = query.trim().toLowerCase()
  const typedId = parseProjectIssueId(query, prefixes)
  const typedKey = typedId === null ? null : keyOf(typedId)
  const open = [...candidates.values()].filter(({ issueId, classified }) => !classified.closed && (keyOf(issueId) === typedKey || !isElsewhere?.(issueId)))
  if (needle === '') {
    const planned = ({ classified }: Candidate) => (classified.state === 'planned' ? 0 : 1)
    const startable = open.filter(({ classified }) => classified.startable).sort((a, b) => planned(a) - planned(b) || newestFirst(a, b))
    return capped(startable.map(toOption))
  }

  const rank = ({ issueId }: Candidate) => (
    keyOf(issueId) === typedKey ? 0 : issueId.toLowerCase().startsWith(needle) ? 1 : 2
  )
  const options = open
    .filter((row) => keyOf(row.issueId) === typedKey || issueMatches({ identifier: row.issueId, title: row.title }, needle))
    .sort((a, b) => rank(a) - rank(b) || newestFirst(a, b))
    .map(toOption)

  // A typed ID can always be submitted, also when it is closed or not loaded.
  if (typedId !== null && typedKey !== null && !options.some((option) => keyOf(option.issueId) === typedKey)) {
    const closed = candidates.get(typedKey)
    if (closed) {
      options.unshift(toOption(closed))
    } else {
      const { state, outcome } = classifyId(typedId, undefined)
      options.unshift({ issueId: typedId, title: NOT_LOADED_TITLE, state: outcome === 'plan' ? null : state, outcome, loaded: false })
    }
  }
  return capped(options)
}

function capped(options: IssueOption[]): { options: IssueOption[]; hidden: number } {
  return { options: options.slice(0, MAX_OPTIONS), hidden: Math.max(0, options.length - MAX_OPTIONS) }
}

/** The label of the last row, which opens the create step. */
export function createRowLabel(query: string, prefixes: readonly string[]): string {
  const text = query.trim()
  return text !== '' && parseProjectIssueId(text, prefixes) === null ? `Create "${text}"` : 'Create new issue'
}
