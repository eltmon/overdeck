import { useRef, useState, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { Bot, FolderGit2, GitBranch, Tag } from 'lucide-react'
import { deriveProjectCi, redMainRow, redMainWord, type RedMainWord } from '@overdeck/contracts'
import { useNow } from '../../../hooks/useNow'
import { projectCiTitle } from '../../../lib/projectCiTitle'
import { useOneProjectNews, useQuietNews } from '../../../lib/projectNews'
import { agoWords } from '../../../lib/projectFreshness'
import { selectProjectCi, useDashboardStore } from '../../../lib/store'
import { formatRelativeTime } from '../../../lib/dashboard-utils'
import { cn } from '../../../lib/utils'
import { abbreviateHome } from '../../chat/header/ConversationStatusLine'
import { MenuOverlay, PopoverSurface } from '../../shared/ContextMenu'
import { ProjectDeployChip } from '../../CommandDeck/ProjectDeployChip'
import { findProjectIdentity, useGitHubIdentities } from '../../CommandDeck/ProjectTree/useGitHubIdentities'
import { ProjectReleasePanel } from './ProjectReleasePanel'
import { useReleaseStatus } from './useReleaseStatus'
import styles from './home.module.css'

/** The fields the release segment reads. */
interface ReleaseStatus {
  available: boolean
  runs: Array<{ tag: string; status: string; conclusion: string | null; updatedAt: string }>
  error?: string
}

export interface HomeMetaLineProps {
  projectKey: string
  /** The registered repository; absent for a project without one. */
  repo?: { label: string; href: string }
  /** The registered checkout path; shown with the home directory as `~`. */
  path?: string
  branch: string
}

type Tone = 'bad' | 'live'

/**
 * Only these classes colour a word. A module class and a Tailwind utility have
 * equal specificity, so a colour in .metaItem or .metaButton would win over a
 * utility: that is how a failing CI run used to render grey (PAN-6898).
 */
const TONE_CLASS: Record<Tone, string | undefined> = { bad: styles.toneBad, live: styles.toneLive }

interface ReleaseWord {
  text: string
  title?: string
  tone?: Tone
}

/** The release segment's words, or null while unknown. */
export function releaseWord(status: ReleaseStatus | undefined): ReleaseWord | null {
  if (!status) return null
  if (!status.available) return { text: 'No releases' }
  // Read `runs` defensively: a malformed response must not crash Home.
  const latest = Array.isArray(status.runs) ? status.runs[0] : undefined
  if (!latest && status.error) return { text: 'Releases not known', title: status.error }
  if (!latest) return { text: 'No release runs yet' }
  if (latest.status !== 'completed') return { text: `releasing ${latest.tag}…`, tone: 'live' }
  if (latest.conclusion === 'success') {
    const when = formatRelativeTime(latest.updatedAt)
    return { text: `${latest.tag}, ${when}`, title: `${latest.tag} released ${when}` }
  }
  return { text: `${latest.tag} release failed`, tone: 'bad' }
}

function ReleaseSegment({ projectKey }: { projectKey: string }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const { data } = useReleaseStatus(projectKey)
  const word = releaseWord(data)
  if (!word) return null
  const content = <><Tag aria-hidden />{word.text}</>
  const tone = word.tone && TONE_CLASS[word.tone]
  if (!data?.available) return <span className={cn(styles.metaItem, tone)}>{content}</span>

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={cn(styles.metaItem, styles.metaButton, tone)}
        title={word.title}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {content}
      </button>
      {/* Portaled: Home's size container can become the containing block of a fixed child. */}
      {open && createPortal(
        <>
          <MenuOverlay onClick={() => setOpen(false)} />
          <PopoverSurface
            aria-label="Release details"
            onClose={() => setOpen(false)}
            returnFocusRef={buttonRef}
            anchorRef={buttonRef}
            className="fixed z-[1000] w-[520px]"
          >
            <ProjectReleasePanel projectKey={projectKey} />
          </PopoverSurface>
        </>,
        document.body,
      )}
    </>
  )
}

function Dot({ className }: { className: string }) {
  return <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${className}`} />
}

/** Passing stays muted with a green dot; only failing and running colour the word (D-4). */
const CI_STYLE: Record<'success' | 'failure' | 'queued' | 'in_progress', { dot: string; tone?: Tone }> = {
  success: { dot: 'bg-state-done' },
  failure: { dot: 'bg-state-stuck', tone: 'bad' },
  queued: { dot: 'bg-state-live', tone: 'live' },
  in_progress: { dot: 'bg-state-live', tone: 'live' },
}

/** What Overdeck does about a red default branch (PAN-7478). Only the last one waits for a person. */
const RED_WORD: Record<RedMainWord, { text: string; dot: string; tone: Tone }> = {
  checking: { text: 'being checked again', dot: 'bg-state-live', tone: 'live' },
  repairing: { text: 'being repaired', dot: 'bg-state-live', tone: 'live' },
  stuck: { text: 'nobody repairs it', dot: 'bg-state-stuck', tone: 'bad' },
}

/** `repo` is the registered `owner/name`, by which the red entry is known also before a CI result is. */
function CiSegment({ projectKey, repo }: { projectKey: string; repo?: string }) {
  const record = useDashboardStore(selectProjectCi(projectKey))
  const now = useNow()
  const { data } = useReleaseStatus(projectKey)
  const name = repo ?? record?.repo
  // The pushed row, not the release status: that one is up to 5 minutes old and costs GitHub reads.
  const redRow = useDashboardStore((state) => (name ? redMainRow(Object.values(state.activityFeedByKey), name) : null))
  // PAN-8099: the query of the news line, which says whether the user can push here.
  const { news } = useOneProjectNews(projectKey)
  const isQuiet = useQuietNews(news?.ofOthers === true)(news)
  // Nobody here repairs a repository of others: an entry of it is from before.
  const word = redRow && name && !news?.ofOthers ? redMainWord([redRow], name) : null
  const ci = record && Object.keys(record.suites).length > 0 ? deriveProjectCi(record) : null
  const quiet = ci?.state === 'failure' ? data?.quietRedMain : null
  if (redRow && word && !quiet) {
    const { text, dot, tone } = RED_WORD[word]
    return (
      <CiLink href={redRow.link ?? `https://github.com/${name}/actions`} state={`red-${word}`} title={redRow.message} dot={dot} tone={tone}>
        {`${record?.branch ?? 'main'} red, ${text}`}
      </CiLink>
    )
  }
  if (!record || !ci) {
    return (
      <span className={styles.metaItem} title="No CI results have been recorded for this project">
        <Dot className="bg-state-waiting" />
        No CI yet
      </span>
    )
  }

  const { state, completed, total, href: ciHref } = ci
  const href = quiet?.url ?? ciHref
  // From before a restart: no signal colour until GitHub confirmed it, and it says how old it is (PAN-7623).
  // PAN-8099: nor one for a failure that the user cannot repair.
  const isNeutral = quiet || record.lastKnown || (isQuiet && state === 'failure')
  const { dot, tone } = isNeutral ? { dot: 'bg-state-waiting', tone: undefined } : CI_STYLE[state]
  const text = quiet ? `${record.branch} red${quiet.since ? ` since ${new Date(quiet.since).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : ''} (${quiet.sha.slice(0, 7)})`
    : record.lastKnown ? `CI was ${state === 'failure' ? 'failing' : 'passing'} ${agoWords(now.getTime() - Date.parse(record.updatedAt))}`
    : state === 'success' ? 'CI passing'
    : state === 'failure' ? 'CI failing'
    : `CI running ${completed}/${total}`
  return (
    <CiLink
      href={href}
      state={state}
      dot={dot}
      tone={tone}
      title={quiet
        ? `${record.branch} @ ${quiet.sha.slice(0, 7)} failed. Nobody pushed or opened a pull request in the last week, so Overdeck leaves it alone.`
        : projectCiTitle(record, ci)}
    >
      {text}
    </CiLink>
  )
}

function CiLink({ href, state, title, dot, tone, children }: { href: string; state: string; title: string; dot: string; tone?: Tone; children: string }) {
  const open = (event: SyntheticEvent) => {
    event.stopPropagation()
    window.open(href, '_blank', 'noopener,noreferrer')
  }
  return (
    <span
      role="link"
      tabIndex={0}
      data-ci-state={state}
      className={cn(styles.metaItem, styles.metaButton, tone && TONE_CLASS[tone])}
      title={title}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') open(event)
      }}
    >
      <Dot className={dot} />
      {children}
    </span>
  )
}

/** Who acts on the repository; the owner is in the tooltip, because the repository link already names it (D-13). */
function IdentitySegment({ projectKey }: { projectKey: string }) {
  const { data } = useGitHubIdentities()
  const found = findProjectIdentity(data, projectKey)
  if (!found) return null

  const { owner, project } = found
  const signedOut = project.mode === 'none'
  return (
    <span
      data-meta="identity"
      className={cn(styles.metaItem, signedOut && TONE_CLASS.bad)}
      title={signedOut
        ? `Owner ${owner}. ${project.detail}`
        : `Owner ${owner}. Overdeck acts on this repository as ${project.actor}. ${project.detail}`}
    >
      <Bot aria-hidden />
      {signedOut ? 'not signed in' : project.actor}
    </span>
  )
}

/**
 * PAN-6898 — repository · path · branch · release · CI · deploy · identity.
 * A segment whose source is absent renders nothing.
 */
export function HomeMetaLine({ projectKey, repo, path, branch }: HomeMetaLineProps) {
  return (
    <div className={styles.metaLine} data-testid="home-meta-line">
      {repo && (
        <a
          className={cn(styles.metaItem, styles.metaButton)}
          href={repo.href}
          target="_blank"
          rel="noopener noreferrer"
          title={`Open ${repo.label}`}
        >
          <FolderGit2 aria-hidden />
          {repo.label}
        </a>
      )}
      {path && <span className={cn(styles.metaItem, styles.metaMono)} data-meta="path">{abbreviateHome(path)}</span>}
      <span className={cn(styles.metaItem, styles.metaMono)} title="Working branch">
        <GitBranch aria-hidden />
        {branch}
      </span>
      <ReleaseSegment projectKey={projectKey} />
      <CiSegment projectKey={projectKey} repo={repo?.label} />
      <ProjectDeployChip projectKey={projectKey} className={cn(styles.metaItem, styles.metaDeploy)} />
      <IdentitySegment projectKey={projectKey} />
    </div>
  )
}
