import { freshnessParts, freshnessTooltip, useProjectFreshness, useRefreshNow } from '../../../lib/projectFreshness'
import { useChangeProjects } from '../../../lib/projectPersonal'
import { cn } from '../../../lib/utils'
import styles from './home.module.css'

function RefreshNowButton({ projectKey }: { projectKey: string }) {
  const { refresh, checking, problem } = useRefreshNow(projectKey)
  return (
    <>
      <button type="button" className={cn(styles.metaItem, styles.metaButton, styles.refreshNow, 'text-foreground disabled:text-muted-foreground')} disabled={checking} onClick={refresh}>
        {checking ? 'Checking…' : 'Refresh now'}
      </button>
      <span role="status" className={styles.freshnessPart}>{problem}</span>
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

/** PAN-7680: how old the issues, the pull requests and the main branch on this page are. Nothing without a fact, unless the project is asleep. */
export function ProjectFreshnessLine({ projectKey }: { projectKey: string }) {
  const { project, nowMs } = useProjectFreshness(projectKey)
  const parts = project ? freshnessParts(project, nowMs) : []
  if (!project || (parts.length === 0 && !project.sleep)) return null
  return (
    <div className={styles.metaLine} data-testid="project-freshness" title={freshnessTooltip(project)}>
      {parts.map(({ text, failed }) => (
        <span key={text} className={cn(styles.freshnessPart, failed && styles.toneBad)}>{text}</span>
      ))}
      {project.sleep && <Asleep projectKey={projectKey} />}
      {/* A new project starts without the answer of the last one. */}
      <RefreshNowButton key={projectKey} projectKey={projectKey} />
    </div>
  )
}
