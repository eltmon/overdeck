/**
 * The ready-to-PR branch list of the branch review page (PAN-6703): one
 * section per review repo, each fetched from `GET /api/diffs/branches`. A row
 * shows the commits ahead of its base, its stack parent and its upstream
 * status (PRD Decision D6); clicking it selects the branch, and its icon
 * button opens the branch in a new window.
 */
import { useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { ExternalLink } from 'lucide-react'
import { branchReviewPath, type ReviewBranch, type ReviewBranchesResponse, type ReviewRepo } from '@overdeck/contracts'
import { cn } from '../../lib/utils'

/** A review repo; `other` marks a URL repo that is not one of the project's review repos (Decision D14). */
export interface BranchReviewRepoEntry extends ReviewRepo {
  other: boolean
}

interface BranchReviewListProps {
  project: string
  repos: BranchReviewRepoEntry[]
  selectedRepo?: string
  selectedHead?: string
  onSelect(repo: BranchReviewRepoEntry, branch: ReviewBranch): void
}

const FILTER_THRESHOLD = 8

async function fetchBranches(repo: string): Promise<ReviewBranchesResponse> {
  const res = await fetch(`/api/diffs/branches?${new URLSearchParams({ repo }).toString()}`)
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `Failed to load branches: ${res.status}`)
  }
  return (await res.json()) as ReviewBranchesResponse
}

function upstreamText(upstream: ReviewBranch['upstream']): string {
  if (!upstream) return 'not pushed'
  if (upstream.gone) return 'upstream gone'
  if (upstream.ahead > 0) return `${upstream.ahead} unpushed`
  return 'pushed'
}

function aheadText(branch: ReviewBranch): string {
  const count = `${branch.aheadOfBase}${branch.aheadCapped ? '+' : ''}`
  return `${count} ${branch.aheadOfBase === 1 && !branch.aheadCapped ? 'commit' : 'commits'} ahead of ${branch.base}`
}

export function BranchReviewList({ project, repos, selectedRepo, selectedHead, onSelect }: BranchReviewListProps) {
  const [filter, setFilter] = useState('')
  const results = useQueries({
    queries: repos.map((repo) => ({
      queryKey: ['branch-review-branches', repo.path],
      queryFn: () => fetchBranches(repo.path),
    })),
  })

  const total = results.reduce((sum, result) => sum + (result.data?.branches.length ?? 0), 0)
  const needle = filter.trim().toLowerCase()
  const showHeadings = repos.length > 1

  if (repos.length === 0) {
    return <p className="px-3 py-3 text-xs text-muted-foreground">This project has no repository on disk.</p>
  }

  return (
    <div className="flex flex-col">
      {total > FILTER_THRESHOLD && (
        <div className="border-b border-border/70 px-3 py-2">
          <input
            className="h-7 w-full rounded-md border border-border/70 bg-background px-2 font-mono text-[11px] text-foreground placeholder:text-muted-foreground/60"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter branches"
            aria-label="Filter branches"
            spellCheck={false}
          />
        </div>
      )}
      {repos.map((repo, index) => {
        const result = results[index]
        const data = result?.data
        const branches = (data?.branches ?? []).filter((branch) => !needle || branch.name.toLowerCase().includes(needle))
        return (
          <section key={repo.path} className="border-b border-border/50 last:border-b-0">
            {showHeadings && (
              <h2 className="px-3 pt-3 pb-1 text-[11px] font-medium text-muted-foreground">
                {repo.other ? `Other: ${repo.path}` : repo.name}
              </h2>
            )}
            {result?.error ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">{result.error.message}</p>
            ) : !data ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">Loading branches…</p>
            ) : data.defaultBase === null ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                No base branch found (looked for the project&apos;s PR target, origin/HEAD, main and master). Pick a base in the compare bar.
              </p>
            ) : data.branches.length === 0 ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                No local branch is ahead of <span className="font-mono">{data.defaultBase.ref}</span>.
              </p>
            ) : (
              <ul className="py-1">
                {branches.map((branch) => {
                  const selected = repo.path === selectedRepo && branch.name === selectedHead
                  const link = branchReviewPath({ project, repo: repo.path, head: branch.name, base: branch.base, mode: 'three-dot' })
                  return (
                    <li key={branch.name} className={cn('group flex items-start', selected && 'bg-accent text-accent-foreground')}>
                      <button
                        type="button"
                        className="min-w-0 flex-1 px-3 py-1.5 text-left hover:bg-accent/60"
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => onSelect(repo, branch)}
                      >
                        <div className="truncate font-mono text-xs text-foreground">{branch.name}</div>
                        <div className="truncate text-[11px] text-muted-foreground">{branch.subject}</div>
                        <div className="text-[11px] text-muted-foreground">
                          <span>{aheadText(branch)}</span>
                          {branch.parent && <span> · stacked on <span className="font-mono">{branch.parent}</span></span>}
                          <span> · {upstreamText(branch.upstream)}</span>
                        </div>
                      </button>
                      <button
                        type="button"
                        className="mt-1.5 mr-2 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                        aria-label={`Open ${branch.name} in new window`}
                        title="Open in new window"
                        onClick={() => window.open(link, '_blank', 'width=1200,height=850')}
                      >
                        <ExternalLink className="size-3" />
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            {data?.truncated && (
              <p className="px-3 pb-2 text-[11px] text-muted-foreground/80">Showing the 200 most recently committed branches.</p>
            )}
          </section>
        )
      })}
    </div>
  )
}
