import { freshnessParts, freshnessTooltip, useProjectFreshness } from '../../../lib/projectFreshness'
import { cn } from '../../../lib/utils'
import styles from './home.module.css'

/** PAN-7680: how old the issues, the pull requests and the main branch on this page are. Nothing without a fact. */
export function ProjectFreshnessLine({ projectKey }: { projectKey: string }) {
  const { project, nowMs } = useProjectFreshness(projectKey)
  const parts = project ? freshnessParts(project, nowMs) : []
  if (!project || parts.length === 0) return null
  return (
    <div className={styles.metaLine} data-testid="project-freshness" title={freshnessTooltip(project)}>
      {parts.map(({ text, failed }) => (
        <span key={text} className={cn(styles.freshnessPart, failed && styles.toneBad)}>{text}</span>
      ))}
    </div>
  )
}
