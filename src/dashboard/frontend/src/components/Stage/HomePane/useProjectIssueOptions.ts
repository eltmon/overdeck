import { selectIssues, useDashboardStore } from '../../../lib/store'
import type { Issue } from '../../../types'
import { isRunningAgentStatus } from '../../AgentPillPopoverRow'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/feature-types'
import { buildIssueOptions } from './startIssueOptions'

/** The issues a search text finds in one project, for the Start an issue dialog and Home's message box (PAN-6899). */
export function useProjectIssueOptions({ query, prefixes, features, isElsewhere }: {
  query: string
  prefixes: readonly string[]
  features: readonly ProjectFeature[]
  /** Whether a ticket's home is another project that shares the prefix; it is found only by its ID (PAN-7807). */
  isElsewhere?: (issueId: string) => boolean
}) {
  const issues = useDashboardStore(selectIssues) as Issue[]
  const derivedById = useDashboardStore((s) => s.derivedIssueStateByIssueId)
  const agentsById = useDashboardStore((s) => s.agentsById)
  const activeIssueIds = new Set(
    Object.values(agentsById).flatMap((agent) => (agent.issueId && isRunningAgentStatus(agent.status) ? [agent.issueId.toUpperCase()] : [])),
  )
  return buildIssueOptions({ query, prefixes, issues, features, derivedById, activeIssueIds, isElsewhere })
}
