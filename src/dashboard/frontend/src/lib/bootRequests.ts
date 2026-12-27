/**
 * Requests that must leave the browser before React mounts (PAN-5178).
 *
 * A tab open sends dozens of REST requests in one React commit (PAN-7440 counted
 * 66 before the two bundles below). On an HTTP/1.1 origin Chromium sends 6 at a
 * time, so a request issued late waits 1 to 2 s in the browser; on HTTP/2 it
 * reaches a busy server last.
 * The session mint gates every /ws/rpc call (WsTransport awaits it), so it
 * is sent here, first. Callers that need it later share the same promise.
 * The two reads that the first rows wait for follow it (PAN-7369), then the two
 * bundles of small statuses (`bootAnswers.ts`) and the settings (PAN-7440).
 */
import type { FetchQueryOptions, QueryClient } from '@tanstack/react-query'
import { BRANCH_REVIEW_PATHNAME } from '@overdeck/contracts'

import { getIssueIdFromPath } from '../App/routes'
import { sharedRouteCode } from '../components/chat/sharing/joinApi'
import { fetchProjects } from '../components/CommandDeck/projectsData'
import { fetchIssueRecord, issueRecordQueryKey } from '../components/issue-view/useIssueRecord'
import { bootAnswerQueries } from './bootAnswers'
import { readSettings } from './settingsRead'
import { ensureDashboardSession } from './wsTransport'

export interface BootLocation { readonly pathname: string; readonly search: string; readonly hash: string }

/** The issue a page load names: `?issue=<ID>` on any route, else `/issues/<ID>`. */
export function deepLinkedIssueId(location: BootLocation): string | null {
  const fromQuery = new URLSearchParams(location.search).get('issue')?.trim()
  if (fromQuery) return fromQuery
  const fromPath = getIssueIdFromPath(location.pathname)?.trim()
  return fromPath ? fromPath : null
}

/** The phone app, pop-outs, a bare terminal and the branch review page have no project list. */
function showsProjects({ pathname, search }: BootLocation): boolean {
  return !/^\/(?:m|popout|terminal)(?:\/|$)/.test(pathname)
    && pathname !== BRANCH_REVIEW_PATHNAME
    && !new URLSearchParams(search).get('terminal')
}

/**
 * D-4a: a first visit (#pair=, #overdeck_token=) has no credential until the
 * session settles, so the early read may answer 401. Refetch it then.
 */
function prefetchBesideSession<T>(queryClient: QueryClient, session: Promise<void>, query: FetchQueryOptions<T> & { queryKey: readonly unknown[] }): void {
  const { queryKey } = query
  void Promise.allSettled([queryClient.prefetchQuery(query), session]).then(([, sessionResult]) => {
    if (sessionResult.status !== 'fulfilled') return
    if (queryClient.getQueryState(queryKey)?.status !== 'error') return
    void queryClient.invalidateQueries({ queryKey, exact: true })
  })
}

/** The low-cost pill and the model pickers join this one. */
async function fetchSettings() {
  const settings = await readSettings()
  if (!settings) throw new Error('GET /api/settings failed')
  return settings
}

export function startBootRequests(queryClient: QueryClient, location: BootLocation = window.location): void {
  if (sharedRouteCode(location.hash)) return
  const session = ensureDashboardSession()
  void session.catch(() => {})
  const issueId = deepLinkedIssueId(location)
  if (issueId) {
    prefetchBesideSession(queryClient, session, {
      queryKey: issueRecordQueryKey(issueId),
      queryFn: () => fetchIssueRecord(issueId),
      staleTime: 30_000,
    })
  }
  if (showsProjects(location)) {
    // The mint is sent in a microtask of its own, so this leaves right after it, and before React's first commit.
    queueMicrotask(() => {
      prefetchBesideSession(queryClient, session, { queryKey: ['command-deck-projects'], queryFn: fetchProjects })
      for (const query of bootAnswerQueries(session)) prefetchBesideSession(queryClient, session, query)
      prefetchBesideSession(queryClient, session, { queryKey: ['settings'], queryFn: fetchSettings, retry: false })
    })
  }
}
