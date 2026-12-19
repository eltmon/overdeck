/**
 * The ready-to-PR branch list and stack-parent detection for the branch review
 * view (PAN-6703).
 *
 * - `listReviewBranches` lists the local branches that are ahead of the default
 *   base (PRD Decision D5), each with its upstream status (D6) and its stack
 *   parent (D4): the nearest other local branch whose tip is one of the
 *   branch's own commits. A stacked branch is reviewed against its parent.
 * - `reviewBaseFor` answers the same question for one head ref, for
 *   `pan review-branch`.
 *
 * At most 200 branches are examined and at most 8 git processes run at once
 * (NFR-3). Every git call is `execFile` with an argument array (NFR-1, NFR-2).
 */

import type { ReviewBranch, ReviewBranchesResponse, ReviewBranchUpstream } from '@overdeck/contracts'
import { validateRefShape } from './compare.js'
import { commitShaOf, gitOrEmpty, resolveDefaultBase } from './review-base.js'

const MAX_BRANCHES = 200
const AHEAD_CAP = 1000
const GIT_CONCURRENCY = 8

interface LocalBranch { name: string; sha: string }

/**
 * The stack parent of `head` (PRD Decision D4 steps 3 and 4): among the other
 * local branches whose tip is in `aheadShas` (head's own commits, newest first),
 * the one with the lowest index; a tie at the same sha goes to the name that
 * sorts first. `index` is the number of head's commits on top of the parent.
 */
export function findStackParent(
  aheadShas: string[],
  head: LocalBranch,
  branches: LocalBranch[],
): { name: string; index: number } | null {
  const indexOf = new Map(aheadShas.map((sha, index) => [sha, index]))
  let best: { name: string; index: number } | null = null
  for (const branch of branches) {
    if (branch.name === head.name || branch.sha === head.sha) continue
    const index = indexOf.get(branch.sha)
    if (index === undefined) continue
    if (!best || index < best.index || (index === best.index && branch.name.localeCompare(best.name) < 0)) {
      best = { name: branch.name, index }
    }
  }
  return best
}

/** Parse `%(upstream:track)` text (PRD Decision D6): `[gone]`, `[ahead N]`, `[behind M]`, `[ahead N, behind M]`, or empty. */
export function parseUpstreamTrack(track: string): { ahead: number; behind: number; gone: boolean } {
  if (track.trim() === '[gone]') return { ahead: 0, behind: 0, gone: true }
  const ahead = /ahead (\d+)/.exec(track)
  const behind = /behind (\d+)/.exec(track)
  return { ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0, gone: false }
}

/** Run `fn` over `items` with at most `limit` calls in flight; results keep the input order. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** Head's own commits, newest first in topological order, at most 1001 (PRD Decision D4 step 1). */
async function aheadShasOf(repoRoot: string, headSha: string, baseSha: string): Promise<string[]> {
  const out = await gitOrEmpty(repoRoot, ['rev-list', '--topo-order', `--max-count=${AHEAD_CAP + 1}`, headSha, `^${baseSha}`])
  return out.split('\n').filter(Boolean)
}

/**
 * The local branch that is the default base itself: `main` for `origin/main` or
 * `main`. It is never listed (D5) and never a stack parent: a pull request
 * targets the default base, so a branch built on it is reviewed against it.
 */
function baseBranchName(baseRef: string): string {
  return baseRef.startsWith('origin/') ? baseRef.slice('origin/'.length) : baseRef
}

/** The local branches that are ahead of the default base, newest commit first (PRD D4, D5, D6). */
export async function listReviewBranches(repoRoot: string, configured: string | null): Promise<ReviewBranchesResponse> {
  const defaultBase = await resolveDefaultBase(repoRoot, configured)
  if (!defaultBase) return { repoRoot, defaultBase: null, branches: [], truncated: false }

  const out = await gitOrEmpty(repoRoot, [
    'for-each-ref', '--sort=-committerdate', `--count=${MAX_BRANCHES + 1}`,
    '--format=%(refname:short)%00%(objectname)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:iso-strict)%00%(subject)',
    'refs/heads',
  ])
  const rows = out.split('\n').filter(Boolean).map((line) => {
    const [name = '', sha = '', upstream = '', track = '', date = '', subject = ''] = line.split('\0')
    return { name, sha, upstream, track, date, subject }
  })
  const truncated = rows.length > MAX_BRANCHES
  const baseName = baseBranchName(defaultBase.ref)
  const examined = rows.slice(0, MAX_BRANCHES).filter((row) => row.name !== baseName)

  const aheadLists = await mapWithConcurrency(examined, GIT_CONCURRENCY, (row) => aheadShasOf(repoRoot, row.sha, defaultBase.sha))

  const branches: ReviewBranch[] = []
  examined.forEach((row, i) => {
    const aheadShas = aheadLists[i]
    if (aheadShas.length === 0) return
    const ahead = Math.min(aheadShas.length, AHEAD_CAP)
    const parent = findStackParent(aheadShas, row, examined)
    const upstream: ReviewBranchUpstream | null = row.upstream ? { ref: row.upstream, ...parseUpstreamTrack(row.track) } : null
    branches.push({
      name: row.name,
      sha: row.sha,
      subject: row.subject,
      date: row.date,
      ahead,
      aheadCapped: aheadShas.length > AHEAD_CAP,
      aheadOfBase: parent?.index ?? ahead,
      parent: parent?.name ?? null,
      base: parent?.name ?? defaultBase.ref,
      upstream,
    })
  })

  return { repoRoot, defaultBase, branches, truncated }
}

/**
 * The base to review `headRef` against (FR-4): its stack parent when it is a
 * local branch with one, else the default base. Null when there is no default base.
 */
export async function reviewBaseFor(
  repoRoot: string,
  headRef: string,
  configured: string | null,
): Promise<{ ref: string; stackedOn: string | null } | null> {
  const defaultBase = await resolveDefaultBase(repoRoot, configured)
  if (!defaultBase) return null
  const fallback = { ref: defaultBase.ref, stackedOn: null }

  if (!validateRefShape(headRef).ok) return fallback
  const headSha = await commitShaOf(repoRoot, `refs/heads/${headRef}`)
  if (!headSha) return fallback

  const aheadShas = await aheadShasOf(repoRoot, headSha, defaultBase.sha)
  if (aheadShas.length === 0) return fallback

  const baseName = baseBranchName(defaultBase.ref)
  const out = await gitOrEmpty(repoRoot, ['for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads'])
  const branches = out.split('\n').filter(Boolean)
    .map((line) => {
      const [name = '', sha = ''] = line.split('\0')
      return { name, sha }
    })
    .filter((branch) => branch.name !== baseName)

  const parent = findStackParent(aheadShas, { name: headRef, sha: headSha }, branches)
  return parent ? { ref: parent.name, stackedOn: parent.name } : fallback
}
