import { useState } from 'react'
import { Bot, MessageSquare } from 'lucide-react'
import { toast } from 'sonner'
import type { ProjectChanges, ProjectCommit } from '@overdeck/contracts'
import type { Conversation } from '../../CommandDeck/ConversationList'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode'
import { navigateToIssue } from '../../AgentPillPopoverRow'
import { IssuePeek } from '../../issue-detail/IssuePeek'
import { IssueAnchor } from '../../issue-link/IssueAnchor'
import { cn } from '../../../lib/utils'
import { isBookkeepingCommit } from './bookkeepingCommits'
import styles from './recentChanges.module.css'

const TODAY_MIN = 10
const TODAY_CAP = 50
const FALLBACK_COUNT = 10

export interface RecentChangesProps {
  changes: { data?: ProjectChanges; isLoading: boolean; isError: boolean; error?: unknown }
  conversations: readonly Conversation[]
  features: readonly ProjectFeature[]
  onOpenConversation: (name: string, title: string) => void
  onSelectFeature: (feature: ProjectFeature) => void
  onAllChanges?: () => void
}

function localMidnight(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
}

export interface RecentPick {
  /** Work commits only. */
  rows: ProjectCommit[]
  /** `rows` plus the bookkeeping commits of the same window, in log order. */
  all: ProjectCommit[]
  hidden: number
  today: boolean
}

/**
 * PAN-5294 G-D11 — today's commits when there are at least 10 (capped at 50),
 * else the newest 10. Only work commits count towards those limits (PAN-6898).
 */
export function pickRecentCommits(commits: readonly ProjectCommit[], now: Date): RecentPick {
  const midnight = localMidnight(now)
  const isToday = (c: ProjectCommit) => new Date(c.authoredAt).getTime() >= midnight
  const work = commits.filter((c) => !isBookkeepingCommit(c))
  const todayWork = work.filter(isToday)
  const today = todayWork.length >= TODAY_MIN
  const source = today ? todayWork : work
  const rows = source.slice(0, today ? TODAY_CAP : FALLBACK_COUNT)
  // The window ends at the last row when older work was cut off, else at midnight or the end of the read (D-3).
  const cut = source.length > rows.length
  const inWindow = cut ? commits.slice(0, commits.indexOf(rows.at(-1)!) + 1) : today ? commits.filter(isToday) : [...commits]
  const listed = new Set(rows)
  const all = inWindow.filter((c) => listed.has(c) || isBookkeepingCommit(c))
  return { rows, all, hidden: all.length - rows.length, today }
}

function commitTime(iso: string, now: Date): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  if (at.getTime() >= localMidnight(now)) {
    return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  }
  return at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

interface Who {
  label: string
  icon: 'conversation' | 'agent' | null
  open?: () => void
  hint?: string
  /** The row opens this issue. */
  issueId?: string
}

function whoFor(
  commit: ProjectCommit,
  { conversations, features, onOpenConversation, onSelectFeature }: Pick<RecentChangesProps, 'conversations' | 'features' | 'onOpenConversation' | 'onSelectFeature'>,
): Who {
  const { by } = commit
  if (by.kind === 'conversation') {
    const conversation = by.id ? conversations.find((c) => c.name === by.id) : undefined
    const label = conversation?.title || by.title || by.id || 'conversation'
    if (!conversation || !by.id) {
      return { label, icon: 'conversation', hint: 'This conversation is not in the list (archived or on another machine)' }
    }
    const name = by.id
    return { label, icon: 'conversation', open: () => onOpenConversation(name, label) }
  }
  if (by.kind === 'agent' && by.title) {
    const issueId = by.title
    const feature = features.find((f) => f.issueId.toUpperCase() === issueId.toUpperCase())
    return { label: issueId, icon: 'agent', issueId, open: () => (feature ? onSelectFeature(feature) : navigateToIssue(issueId)) }
  }
  return { label: 'unattributed', icon: null }
}

function copySha(commit: ProjectCommit) {
  void navigator.clipboard?.writeText(commit.sha).then(
    () => toast(`Copied ${commit.shortSha}`),
    () => toast.error(`Could not copy ${commit.shortSha}`),
  )
}

/**
 * PAN-5294 G-D11 — Recent changes on main: who changed what, from the
 * commit trailers the changes API attributes. A conversation row opens that
 * conversation, an agent row opens its issue; unattributed rows are inert.
 * Bookkeeping commits are hidden behind a toggle (PAN-6898).
 */
export function RecentChanges(props: RecentChangesProps) {
  const { changes, onAllChanges } = props
  const [showBookkeeping, setShowBookkeeping] = useState(false)
  const now = new Date()
  const picked = changes.data ? pickRecentCommits(changes.data.commits, now) : null
  const listed = picked ? (showBookkeeping ? picked.all : picked.rows) : []
  const hidden = changes.isError ? 0 : picked?.hidden ?? 0

  let body
  if (changes.isError) {
    const message = changes.error instanceof Error ? changes.error.message : String(changes.error ?? 'unknown error')
    body = <p className="px-3.5 py-3 text-[13px] text-muted-foreground">Recent changes are unavailable: {message}</p>
  } else if (!changes.data || !picked) {
    body = <p className="px-3.5 py-3 text-[13px] text-muted-foreground">Loading recent changes…</p>
  } else if (listed.length === 0) {
    body = (
      <p className="px-3.5 py-3 text-[13px] text-muted-foreground">
        {hidden > 0 ? 'Only bookkeeping commits' : 'No commits'} on {changes.data.branch} in the last 7 days.
      </p>
    )
  } else {
    body = listed.map((commit, index) => {
      const bookkeeping = isBookkeepingCommit(commit)
      const who = whoFor(commit, props)
      const Icon = who.icon === 'conversation' ? MessageSquare : who.icon === 'agent' ? Bot : null
      // The row is a plain box for the mouse; the subject is its Tab stop, because a narrow pane hides the author (PAN-8429).
      const name = `${commit.subject}: ${who.label}`
      const control = 'block w-fit max-w-full truncate text-left -outline-offset-2'
      const subject = who.issueId
        ? <IssueAnchor issueId={who.issueId} onOpen={who.open} aria-label={name} className={control}>{commit.subject}</IssueAnchor>
        // No handler of its own: the click reaches the row.
        : who.open ? <button type="button" aria-label={name} className={control}>{commit.subject}</button> : commit.subject
      const row = (
        <div
          key={commit.sha}
          data-testid="recent-change-row"
          data-by={commit.by.kind}
          data-bookkeeping={bookkeeping || undefined}
          title={who.hint}
          onClick={who.open}
          className={cn(
            styles.row,
            'border-border px-3.5 py-[7px]',
            index < listed.length - 1 && 'border-b',
            who.open && 'cursor-pointer hover:bg-accent',
          )}
        >
          <button
            type="button"
            title={`Copy ${commit.sha}`}
            aria-label={`Copy ${commit.shortSha}`}
            onClick={(event) => {
              event.stopPropagation()
              copySha(commit)
            }}
            className="justify-self-start font-mono text-[11.5px] text-primary hover:underline"
          >
            {commit.shortSha}
          </button>
          <span className={cn('truncate text-[13px]', bookkeeping ? 'text-muted-foreground' : 'text-foreground')} title={commit.subject}>{subject}</span>
          <span className={cn(styles.author, 'min-w-0 items-center gap-1.5 text-[12px]', Icon ? 'text-body-foreground' : 'text-muted-foreground')}>
            {Icon && <Icon aria-hidden size={13} className="shrink-0 text-muted-foreground" />}
            {/* The subject takes the focus, so this link is no tab stop. */}
            {who.issueId
              ? <IssueAnchor issueId={who.issueId} onOpen={who.open} tabIndex={-1} className="truncate" />
              : <span className="truncate">{who.label}</span>}
          </span>
          <span className="text-right font-mono text-[11.5px] text-muted-foreground">{commitTime(commit.authoredAt, now)}</span>
        </div>
      )
      return who.issueId ? <IssuePeek key={commit.sha} issueId={who.issueId} className="block">{row}</IssuePeek> : row
    })
  }

  return (
    <section aria-label="Recent changes on main" className="flex flex-col gap-2.5">
      <div className="flex items-baseline gap-2.5">
        <h3 className="text-[14px] font-semibold text-foreground">Recent changes on main</h3>
        {picked && picked.rows.length > 0 && (
          <span className="text-[12px] text-muted-foreground">
            {picked.today ? 'today' : picked.rows.length === FALLBACK_COUNT ? 'the last 10 commits' : 'the last 7 days'}
          </span>
        )}
        {onAllChanges && (
          <button
            type="button"
            onClick={onAllChanges}
            className="ml-auto rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            All changes
          </button>
        )}
      </div>
      <div className="overflow-hidden rounded-[10px] border border-border bg-card">
        {body}
        {hidden > 0 && (
          <div
            data-testid="bookkeeping-footer"
            className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-2 text-[12px] text-muted-foreground"
          >
            {showBookkeeping
              ? 'Showing bookkeeping commits too.'
              : `${hidden} bookkeeping ${hidden === 1 ? 'commit' : 'commits'} hidden (backlog sequence, order books, Flywheel notes).`}
            <button
              type="button"
              onClick={() => setShowBookkeeping(!showBookkeeping)}
              className="rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {`${showBookkeeping ? 'Hide' : 'Show'} ${hidden === 1 ? 'it' : 'them'}`}
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
