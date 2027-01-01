// Which project an issue or a conversation belongs to (PAN-5287 §6.6, WI-S7).
//
// One resolver for every count surface, so the needs-you and agents-working
// selectors file items under the same project the sidebar does.

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchRegisteredProjects } from '../../components/CommandDeck/UnknownProjectState'
import { homeOfIssue, useIssueHomesRead, type IssueHomes } from '../issueHomes'
import { fetchConversations } from '../conversationListFetch'
import { usePageStatusPolling } from '../pageStatusPush'
import { NO_READ_ON_MOUNT_AFTER_FAILURE } from '../readAgain'
import { resolveEffectiveProjectKey, type RegisteredProjectLite } from '../../components/CommandDeck/projectsData'

/** A registered project with its issue prefix (GET /api/registered-projects sends `linearTeam`). */
export type ResolverProject = RegisteredProjectLite & { linearTeam?: string | null }

/** The conversation fields the selectors read (a subset of GET /api/conversations rows). */
export interface ConversationLike {
  name: string
  tmuxSession?: string | null
  cwd?: string | null
  projectKey?: string | null
  origin?: string | null
  gitOrigin?: string | null
  isWorking?: boolean
  title?: string | null
  issueId?: string | null
  harness?: string | null
}

export interface ProjectResolver {
  issue(issueId: string): string | undefined
  conversation(name: string): string | undefined
}

export function buildProjectResolver(
  projects: readonly ResolverProject[],
  conversations: readonly ConversationLike[],
  homes?: IssueHomes,
): ProjectResolver {
  return {
    issue(issueId) {
      return homeOfIssue(issueId, projects, homes)
    },
    conversation(name) {
      const conv = conversations.find(
        (c) => c.name === name || c.tmuxSession === name || c.tmuxSession === `conv-${name}`,
      )
      if (!conv) return undefined
      return resolveEffectiveProjectKey(conv, projects) ?? undefined
    },
  }
}

/**
 * The resolver over the shared `['registered-projects']` and `['conversations']` queries. `settled` is false until the
 * projects, and the homes of a shared prefix, are read or failed: before that "no project" only means "not known yet".
 */
export function useProjectResolver(): ProjectResolver & { settled: boolean } {
  const { data: projects, isPending } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects, ...NO_READ_ON_MOUNT_AFTER_FAILURE })
  const { data: conversations } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    ...usePageStatusPolling('conversations', 10_000),
  })
  const { homes, settled: homesSettled } = useIssueHomesRead(projects)
  const settled = !isPending && homesSettled
  return useMemo(
    () => ({
      settled,
      ...buildProjectResolver(
        Array.isArray(projects) ? (projects as ResolverProject[]) : [],
        Array.isArray(conversations) ? conversations : [],
        homes,
      ),
    }),
    [projects, conversations, homes, settled],
  )
}
