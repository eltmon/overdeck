import type { CheckProblem } from '@overdeck/contracts'
import { freshnessParts, freshnessTooltip, ownOnlyWords, useProjectFreshness, useRefreshNow } from '../../../lib/projectFreshness'
import { useChangeProjects } from '../../../lib/projectPersonal'
import { problemWords, type ProblemControl } from '../../../lib/projectProblem'
import { openSettingsSection } from '../../../lib/settingsSection'
import { cn } from '../../../lib/utils'
import styles from './home.module.css'

function RefreshNowButton({ projectKey }: { projectKey: string }) {
  const { refresh, checking, said } = useRefreshNow(projectKey)
  return (
    <>
      <button type="button" className={cn(styles.metaItem, styles.metaButton, styles.refreshNow, 'text-foreground disabled:text-muted-foreground')} disabled={checking} onClick={refresh}>
        {checking ? 'Checking…' : 'Refresh now'}
      </button>
      <span role="status" className={cn(styles.freshnessPart, said?.failed && styles.toneBad)}>{said?.text}</span>
    </>
  )
}

/** PAN-7684: opening a sleeping project keeps it checked only while a page shows it. */
function Asleep({ projectKey }: { projectKey: string }) {
  const change = useChangeProjects()
  return (
    <>
      <span className={styles.freshnessPart}>Asleep when no page shows it</span>
      <button type="button" className={cn(styles.metaItem, styles.metaButton, 'text-foreground')} onClick={() => change([projectKey], { kind: 'wake' })}>
        Wake up
      </button>
    </>
  )
}

const CONTROL_LABELS: Record<ProblemControl, string> = {
  'github-settings': 'GitHub settings',
  'tracker-settings': 'Tracker settings',
}

/** PAN-7746: why the project could not be checked, and the one step that helps. */
function Problem({ projectKey, problem }: { projectKey: string; problem: CheckProblem }) {
  const { why, step, control } = problemWords(problem, projectKey)
  const take: Record<ProblemControl, () => void> = {
    'github-settings': () => openSettingsSection('github-identities'),
    'tracker-settings': () => openSettingsSection('tracker-keys'),
  }
  return (
    <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-4 gap-y-0.5" data-testid="project-problem">
      <span className={styles.freshnessPart}>{why} {step}</span>
      {control && (
        <button type="button" className={cn(styles.metaItem, styles.metaButton, 'text-foreground')} onClick={take[control]}>
          {CONTROL_LABELS[control]}
        </button>
      )}
    </div>
  )
}

/** PAN-7680: how old the issues, the pull requests and the main branch on this page are. Nothing without a fact, unless the project is asleep or has a problem (PAN-7746). */
export function ProjectFreshnessLine({ projectKey }: { projectKey: string }) {
  const { project, nowMs } = useProjectFreshness(projectKey)
  const parts = project ? freshnessParts(project, nowMs) : []
  const problem = project?.sleep ? null : project?.problem
  const ownOnly = project ? ownOnlyWords(project) : null
  if (!project || (parts.length === 0 && !project.sleep && !problem)) return null
  return (
    <div className={styles.metaLine} data-testid="project-freshness" title={freshnessTooltip(project)}>
      {parts.map(({ text, failed }) => (
        <span key={text} className={cn(styles.freshnessPart, failed && styles.toneBad)}>{text}</span>
      ))}
      {project.sleep && <Asleep projectKey={projectKey} />}
      {/* A new project starts without the answer of the last one. */}
      <RefreshNowButton key={projectKey} projectKey={projectKey} />
      {ownOnly && <span className={cn(styles.freshnessPart, 'basis-full')} data-testid="project-own-only">{ownOnly}</span>}
      {problem && <Problem projectKey={projectKey} problem={problem} />}
    </div>
  )
}
