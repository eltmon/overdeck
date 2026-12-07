/**
 * Project Home's browser entry points (PAN-6039, FR-19, CP-H). Project features already carry
 * `resourceDetails.hasWorkspace`, so only the first five running workspaces are queried.
 */
import type { BrowserHistoryEntry } from '@overdeck/contracts'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Camera, ExternalLink, Globe, Server } from 'lucide-react'

import { loadBrowserDevServers } from '../../../lib/browserDevServers'
import { listBrowserHistory } from '../../../lib/browserHistoryApi'
import { openSettingsSection } from '../../../lib/settingsSection'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode'
import { useStageDeck } from '../StageDeckContext'

export const PROJECT_BROWSER_WORKSPACES_SHOWN = 5
export const PROJECT_BROWSER_RECENT_SHOWN = 3

const hostOf = (url: string) => URL.parse(url)?.host ?? url

export interface BrowserHomeCardProps {
  readonly projectKey: string
  readonly features: readonly ProjectFeature[]
  readonly onOpenBrowser: (url?: string) => void
}

function RecentPage({ entry, onOpen }: { readonly entry: BrowserHistoryEntry; readonly onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent" title={entry.url}>
      <Globe size={14} aria-hidden className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{entry.title || hostOf(entry.url)}</span>
      <span className="max-w-[45%] truncate text-[11.5px] text-muted-foreground">{hostOf(entry.url)}</span>
    </button>
  )
}

export function BrowserHomeCard({ projectKey, features, onOpenBrowser }: BrowserHomeCardProps) {
  const deck = useStageDeck()
  const workspaceIssues = features.filter((feature) => feature.resourceDetails?.hasWorkspace).slice(0, PROJECT_BROWSER_WORKSPACES_SHOWN)
  const serverQueries = useQueries({
    queries: workspaceIssues.map((feature) => ({
      queryKey: ['browser-dev-servers', `issue:${feature.issueId}`],
      queryFn: () => loadBrowserDevServers({ kind: 'issue', issueId: feature.issueId }),
      staleTime: 30_000,
    })),
  })
  const recent = useQuery({
    queryKey: ['browser', 'history', 'project-home', projectKey],
    queryFn: () => listBrowserHistory({ project: projectKey, order: 'recent', limit: PROJECT_BROWSER_RECENT_SHOWN }),
    staleTime: 15_000,
  })
  const devServers = workspaceIssues.flatMap((feature, index) =>
    (serverQueries[index]?.data ?? []).map((server) => ({ feature, server })),
  )
  const recentPages = recent.data?.entries ?? []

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
      <div className="grid overflow-hidden rounded-[10px] border border-border bg-card md:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1 border-b border-border p-2.5 md:border-b-0 md:border-r">
          <h4 className="px-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Dev servers</h4>
          {devServers.length === 0 ? (
            <p className="px-2 py-1.5 text-[12px] text-muted-foreground">Dev servers appear when a workspace is running</p>
          ) : (
            devServers.map(({ feature, server }) => (
              <button
                key={`${feature.issueId}:${server.url}`}
                type="button"
                onClick={() => {
                  if (deck?.openBrowserBeside) deck.openBrowserBeside({ owner: { kind: 'issue', issueId: feature.issueId }, url: server.url })
                  else onOpenBrowser(server.url)
                }}
                className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                title={server.url}
              >
                <Server size={14} aria-hidden className="shrink-0 text-muted-foreground" />
                <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">{feature.issueId}</span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{server.label}</span>
                <span className="truncate text-[11.5px] text-muted-foreground">{server.port === null ? hostOf(server.url) : `:${server.port}`}</span>
              </button>
            ))
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-1 p-2.5">
          <h4 className="px-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Recent pages</h4>
          {recentPages.length === 0 ? (
            <p className="px-2 py-1.5 text-[12px] text-muted-foreground">Pages you visit in this project appear here.</p>
          ) : (
            recentPages.map((entry) => <RecentPage key={entry.entryId} entry={entry} onOpen={() => onOpenBrowser(entry.url)} />)
          )}
        </div>
      </div>
    </section>
  )
}
