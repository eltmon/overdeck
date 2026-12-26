/**
 * Project Home's browser entry points (PAN-6039, FR-19, CP-H). Project features already carry
 * `resourceDetails.hasWorkspace`, so only the first five running workspaces are queried: their
 * dev servers in one request, their addresses from the query that open sidebar rows read (PAN-7369).
 * PAN-6047 (§5.10): rows include linked machines' servers (named by machine); a stopped row says
 * "stopped · opens an error page". A row opens on its own machine through `openDevServer` (D-24).
 * PAN-6898: one list, dev servers first, because the card shares its row with Explore.
 */
import type { BrowserHistoryEntry } from '@overdeck/contracts'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Camera, ExternalLink, Globe, Server } from 'lucide-react'

import {
  DEV_SERVERS_REFETCH_MS,
  issuesDevServersQueryKey,
  loadIssuesDevServers,
  mergeDevServerRows,
  openDevServer,
  workspaceDevServerRows,
  type BrowserDevServer,
} from '../../../lib/browserDevServers'
import { listBrowserHistory } from '../../../lib/browserHistoryApi'
import { openSettingsSection } from '../../../lib/settingsSection'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode'
import { workspaceQueryOptions } from '../../CommandDeck/ZoneCOverviewTabs/queries'
import { useStageDeck } from '../StageDeckContext'

export const PROJECT_BROWSER_WORKSPACES_SHOWN = 5
export const PROJECT_BROWSER_RECENT_SHOWN = 3
/** How long the card shows a workspace that any surface has read before it reads it again. */
const WORKSPACE_FRESH_MS = 30_000

const ROW = 'flex min-h-[37px] w-full items-center gap-[9px] border-b border-border px-3.5 py-[7px] text-left last:border-b-0 hover:bg-accent'

const hostOf = (url: string) => URL.parse(url)?.host ?? url

export interface BrowserHomeCardProps {
  readonly projectKey: string
  readonly features: readonly ProjectFeature[]
  readonly onOpenBrowser: (url?: string) => void
}

function RecentPage({ entry, onOpen }: { readonly entry: BrowserHistoryEntry; readonly onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className={ROW} title={entry.url}>
      <Globe size={14} aria-hidden className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{entry.title || hostOf(entry.url)}</span>
      <span className="max-w-[45%] truncate text-[11.5px] text-muted-foreground">{hostOf(entry.url)}</span>
    </button>
  )
}

export function BrowserHomeCard({ projectKey, features, onOpenBrowser }: BrowserHomeCardProps) {
  const deck = useStageDeck()
  const workspaceIssues = features.filter((feature) => feature.resourceDetails?.hasWorkspace).slice(0, PROJECT_BROWSER_WORKSPACES_SHOWN)
  const issueIds = workspaceIssues.map((feature) => feature.issueId)
  const discovered = useQuery({
    queryKey: issuesDevServersQueryKey(issueIds),
    queryFn: () => loadIssuesDevServers(issueIds),
    enabled: issueIds.length > 0,
    staleTime: 5_000,
    // D-13: refetched while the card is mounted.
    refetchInterval: DEV_SERVERS_REFETCH_MS,
    refetchOnWindowFocus: true,
  })
  const workspaces = useQueries({
    queries: issueIds.map((issueId) => ({
      ...workspaceQueryOptions(issueId),
      staleTime: WORKSPACE_FRESH_MS,
      // Counts from the last read of any surface, so a row's read is not repeated here.
      refetchInterval: ({ state }: { state: { dataUpdatedAt: number; errorUpdatedAt: number } }) =>
        Math.max(1_000, Math.max(state.dataUpdatedAt, state.errorUpdatedAt) + WORKSPACE_FRESH_MS - Date.now()),
    })),
  })
  const recent = useQuery({
    queryKey: ['browser', 'history', 'project-home', projectKey],
    queryFn: () => listBrowserHistory({ project: projectKey, order: 'recent', limit: PROJECT_BROWSER_RECENT_SHOWN }),
    staleTime: 15_000,
  })
  const devServers = workspaceIssues.flatMap((feature, index) => {
    const own = (discovered.data ?? []).filter(({ owner }) => owner?.kind === 'issue' && owner.issueId.toUpperCase() === feature.issueId.toUpperCase())
    return mergeDevServerRows(own, workspaceDevServerRows(feature.issueId, workspaces[index]?.data)).map((server) => ({ feature, server }))
  })
  const recentPages = recent.data?.entries ?? []
  const openServer = (issueId: string, server: BrowserDevServer) => {
    const owner = { kind: 'issue', issueId } as const
    const url = server.labelUrl ?? server.url
    if (!deck?.openBrowserBeside) {
      onOpenBrowser(url)
      return
    }
    void openDevServer(server, {
      owner,
      snapshot: null,
      navigate: (target) => deck.openBrowserBeside?.({ owner, url: target }),
      activateTab: (tabId) => deck.openBrowserBeside?.({ owner, tabId }),
    }).catch(() => onOpenBrowser(url))
  }

  return (
    <section aria-label="Browser" className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <h3 className="text-[14px] font-semibold text-foreground">Browser</h3>
        {/* PAN-6052 (D-15): screenshots and recordings live in Settings → Browser → Agents & memory. */}
        <button
          type="button"
          onClick={() => openSettingsSection('captures')}
          className="ml-auto inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Camera size={13} aria-hidden />
          Captures
        </button>
        <button
          type="button"
          onClick={() => onOpenBrowser()}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ExternalLink size={13} aria-hidden />
          Open browser
        </button>
      </div>
      <div className="overflow-hidden rounded-[10px] border border-border bg-card">
        {devServers.length === 0 && recentPages.length === 0 && (
          <p className="px-3.5 py-3 text-[13px] text-muted-foreground">Dev servers and pages you visit appear here.</p>
        )}
        {devServers.map(({ feature, server }) => (
          <button
            key={`${feature.issueId}:${server.machine?.environmentId ?? 'local'}:${server.url}`}
            type="button"
            onClick={() => openServer(feature.issueId, server)}
            className={ROW}
            title={server.labelUrl ?? server.url}
            data-dev-server-status={server.status}
          >
            <Server size={14} aria-hidden className="shrink-0 text-muted-foreground" />
            <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">{feature.issueId}</span>
            <span className={`min-w-0 flex-1 truncate text-[13px] ${server.status === 'stopped' ? 'text-muted-foreground' : 'text-foreground'}`}>
              {server.machine ? `${server.machine.label} ` : ''}
              {server.label}
            </span>
            <span className="truncate text-[11.5px] text-muted-foreground">
              {server.status === 'stopped' ? 'stopped · opens an error page' : server.port === null ? hostOf(server.url) : `:${server.port}`}
            </span>
          </button>
        ))}
        {recentPages.map((entry) => <RecentPage key={entry.entryId} entry={entry} onOpen={() => onOpenBrowser(entry.url)} />)}
      </div>
    </section>
  )
}
