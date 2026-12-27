import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FORGE_READ_SPACING_MS, readForgeAnswer } from '../../../lib/forgeRead'
import { useOpening } from '../../../lib/useOpening'

export interface ReleaseWorkflowJob {
  name: string
  status: string
  conclusion: string | null
  htmlUrl: string | null
}

export interface ReleaseWorkflowRun {
  id: number
  displayTitle: string
  tag: string
  status: string
  conclusion: string | null
  htmlUrl: string
  createdAt: string
  updatedAt: string
}

export interface ProjectReleaseStatus {
  projectKey: string
  available: boolean
  reason?: string
  repo: string | null
  releaseWorkflow: string | null
  runs: ReleaseWorkflowRun[]
  latestRunJobs: ReleaseWorkflowJob[]
  npmPackages: Array<{ name: string; latestVersion: string | null; url: string; error?: string }>
  githubRelease: { tagName: string; htmlUrl: string } | null
  /** The default branch is red, and nobody pushed or opened a pull request for a week (PAN-7331). */
  quietRedMain?: { sha: string; url: string; since: string | null } | null
  error?: string
}

/**
 * `GET /api/projects/:key/release-status`, which asks GitHub and npm for every
 * answer. So it is read when Home opens or is looked at again, at most every
 * 5 minutes, and once a minute only while a release runs (PAN-7396). A read
 * GitHub did not answer never replaces one it answered. Without one, its `error`
 * is set and its empty `runs` says nothing.
 */
export function useReleaseStatus(projectKey: string | undefined) {
  const client = useQueryClient()
  const opening = useOpening(projectKey)
  const queryKey = ['projectReleaseStatus', projectKey]
  return useQuery({
    queryKey,
    queryFn: async () => readForgeAnswer<ProjectReleaseStatus>(await fetch(`/api/projects/${encodeURIComponent(projectKey!)}/release-status`, opening()), () => {
      const known = client.getQueryData<ProjectReleaseStatus>(queryKey)
      return known === undefined || known.error !== undefined
    }),
    enabled: !!projectKey,
    staleTime: ({ state }) => (state.data?.error ? FORGE_READ_SPACING_MS : 5 * 60_000),
    refetchInterval: ({ state }) => {
      const latest = Array.isArray(state.data?.runs) ? state.data.runs[0] : undefined
      return state.status === 'success' && latest && latest.status !== 'completed' ? FORGE_READ_SPACING_MS : false
    },
  })
}
