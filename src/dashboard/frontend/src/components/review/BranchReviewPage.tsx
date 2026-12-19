/**
 * Branch review page at `/review` (PAN-6703): a PR-shaped diff of any local
 * branch of a registered project, with no conversation involved.
 *
 * The URL is the only selection state (`project`, `repo`, `diffBase`,
 * `diffHead`, `diffMode`, plus the panel's own `diffFilePath`), so a reload or
 * a copied link restores the same view. Every URL is built with
 * `branchReviewPath()` from `@overdeck/contracts`. The left column lists the
 * ready-to-PR branches of each review repo; the right column is the
 * compare-only `DiffPanel`.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { branchReviewPath, type BranchReviewMode, type ReviewRepo, type ReviewReposResponse } from '@overdeck/contracts'
import { DiffPanel } from '../DiffPanel'
import { DiffWorkerPoolProvider } from '../DiffWorkerPoolProvider'
import { BranchReviewList, type BranchReviewRepoEntry } from './BranchReviewList'

interface ReviewSearch {
  project?: string
  repo?: string
  head?: string
  base?: string
  mode?: BranchReviewMode
}

function readSearch(): ReviewSearch {
  const params = new URLSearchParams(window.location.search)
  const mode = params.get('diffMode')
  return {
    project: params.get('project') || undefined,
    repo: params.get('repo') || undefined,
    head: params.get('diffHead') || undefined,
    base: params.get('diffBase') || undefined,
    mode: mode === 'two-dot' || mode === 'three-dot' ? mode : undefined,
  }
}

/** Push a new review URL; the popstate event makes the page and the DiffPanel both re-read it. */
function navigate(next: ReviewSearch): void {
  window.history.pushState({}, '', branchReviewPath(next))
  window.dispatchEvent(new PopStateEvent('popstate'))
}

async function fetchReviewRepos(): Promise<ReviewReposResponse> {
  const res = await fetch('/api/diffs/review-repos')
  if (!res.ok) throw new Error(`Failed to load projects: ${res.status}`)
  return (await res.json()) as ReviewReposResponse
}

export default function BranchReviewPage() {
  const [search, setSearch] = useState(readSearch)

  useEffect(() => {
    const onPopState = () => setSearch(readSearch())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const { data, error } = useQuery({ queryKey: ['branch-review-repos'], queryFn: fetchReviewRepos })

  const projects = data?.projects ?? []
  const project =
    projects.find((candidate) => candidate.key === search.project)
    ?? projects.find((candidate) => candidate.repos.some((repo) => repo.path === search.repo))
    ?? projects[0]
  const repos: BranchReviewRepoEntry[] = (project?.repos ?? []).map((repo: ReviewRepo) => ({ ...repo, other: false }))
  if (search.repo && !repos.some((repo) => repo.path === search.repo)) {
    repos.push({ name: 'Other', path: search.repo, other: true })
  }
  const activeRepo = search.repo ?? repos[0]?.path

  let body
  if (error) {
    body = <CenteredNote>{error instanceof Error ? error.message : 'Failed to load projects.'}</CenteredNote>
  } else if (!data) {
    body = <CenteredNote>Loading repositories…</CenteredNote>
  } else if (!project) {
    body = <CenteredNote>No projects are registered.</CenteredNote>
  } else {
    body = (
      <div className="flex min-h-0 flex-1">
        <div className="w-72 shrink-0 overflow-y-auto border-r border-border/70">
          <BranchReviewList
            project={project.key}
            repos={repos}
            selectedRepo={activeRepo}
            selectedHead={search.head}
            onSelect={(repo, branch) =>
              navigate({ project: project.key, repo: repo.path, head: branch.name, base: branch.base, mode: 'three-dot' })
            }
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <DiffWorkerPoolProvider>
            <DiffPanel
              key={activeRepo ?? ''}
              mode="sheet"
              compareOnly
              agentId=""
              turnDiffSummaries={[]}
              repoPath={activeRepo}
              onCompareChange={() => setSearch(readSearch())}
            />
          </DiffWorkerPoolProvider>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 items-center gap-3 border-b border-border/70 px-4 py-2">
        <h1 className="text-sm font-medium text-foreground">Review branches</h1>
        {projects.length > 0 && project && (
          <select
            aria-label="Project"
            className="h-7 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground"
            value={project.key}
            onChange={(event) => navigate({ project: event.target.value })}
          >
            {projects.map((candidate) => (
              <option key={candidate.key} value={candidate.key}>{candidate.name}</option>
            ))}
          </select>
        )}
      </header>
      {body}
    </div>
  )
}

function CenteredNote({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  )
}
