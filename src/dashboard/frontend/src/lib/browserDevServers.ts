/**
 * The dev servers a browser tab owner is likely to open (PAN-6039 WI-36, D-14; PAN-6047 WI-5,
 * §5.10): the new-tab page, the omnibox, the palette and the Home card list them.
 *
 * Rows come from port discovery (`GET /api/browser/dev-servers?<owner>`): running servers the
 * owner started and its configured ports, stopped or not. An issue owner also gets its workspace's
 * Docker/Traefik service URLs (`GET /api/workspaces/:issueId`, `source: 'workspace'`), stopped
 * when the workspace has Docker and its stack is unhealthy or was never provisioned; a workspace
 * row on the same port as a discovered row of the same machine is dropped. A floating owner has
 * none and makes no request.
 *
 * `openDevServer` (D-24) is how every surface opens a row: the current tab navigates only when it
 * browses from the row's machine, otherwise a new tab of the same owner opens on that machine.
 */
import type { BrowserDevServerMachine, BrowserExecutionHost, BrowserTabOwner, BrowserTabSnapshot } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'

import { openBrowserTab } from './browserTabsApi'
import { dashboardMutationJsonHeaders } from './wsTransport'

export interface BrowserDevServer {
  readonly label: string
  readonly url: string
  /** The URL's explicit port, or null when it uses the scheme's default. */
  readonly port: number | null
  readonly status: 'running' | 'stopped'
  readonly source: 'discovered' | 'configured' | 'workspace'
  readonly owner: BrowserTabOwner | null
  /** null: the dashboard's machine. */
  readonly machine: BrowserDevServerMachine | null
  readonly pid: number | null
  readonly stoppable: boolean
  /** The readable `*.localhost` name (WI-7); opened instead of `url` when set. */
  readonly labelUrl?: string
}

export interface BrowserDevServerListing {
  readonly servers: readonly BrowserDevServer[]
  readonly discovery: 'on' | 'off' | 'unsupported'
  /** Why discovery is off or unsupported. */
  readonly message?: string
  /** Linked machines that did not answer. */
  readonly unreachable: readonly BrowserDevServerMachine[]
}

const EMPTY_LISTING: BrowserDevServerListing = { servers: [], discovery: 'on', unreachable: [] }

/** The fields of `GET /api/workspaces/:issueId` that make rows. */
export interface WorkspaceBody {
  readonly frontendUrl?: unknown
  readonly apiUrl?: unknown
  readonly services?: unknown
  readonly hasDocker?: unknown
  readonly stackHealth?: { readonly healthy?: unknown; readonly stackExpected?: unknown } | null
}

const httpUrl = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

const workspaceRow = (label: string, value: unknown, owner: BrowserTabOwner, status: BrowserDevServer['status']): BrowserDevServer | null => {
  const url = httpUrl(value)
  if (url === null) return null
  const port = new URL(url).port
  return {
    label,
    url,
    port: port === '' ? null : Number(port),
    status,
    source: 'workspace',
    owner,
    machine: null,
    pid: null,
    stoppable: false,
  }
}

const readJson = async (response: Response): Promise<unknown> => (response.ok ? response.json().catch(() => null) : null)

async function loadWorkspaceRows(issueId: string, fetchImpl: typeof fetch): Promise<BrowserDevServer[]> {
  return workspaceDevServerRows(issueId, (await readJson(
    await fetchImpl(`/api/workspaces/${encodeURIComponent(issueId)}`, { credentials: 'include' }),
  )) as WorkspaceBody | null)
}

/** The service URLs of an issue's workspace as rows; none while the workspace is not known. */
export function workspaceDevServerRows(issueId: string, body: WorkspaceBody | null | undefined): BrowserDevServer[] {
  if (!body) return []
  const owner: BrowserTabOwner = { kind: 'issue', issueId }
  const health = body.stackHealth ?? null
  const stopped = body.hasDocker === true && health !== null && (health.healthy === false || health.stackExpected === false)
  const status = stopped ? 'stopped' : 'running'
  const services = Array.isArray(body.services) ? (body.services as ReadonlyArray<{ name?: unknown; url?: unknown }>) : []
  const fromServices = services
    .map((service) => workspaceRow(typeof service.name === 'string' ? service.name : 'Server', service.url, owner, status))
    .filter((server): server is BrowserDevServer => server !== null)
  if (fromServices.length > 0) return fromServices
  return [workspaceRow('Frontend', body.frontendUrl, owner, status), workspaceRow('API', body.apiUrl, owner, status)].filter(
    (server): server is BrowserDevServer => server !== null,
  )
}

const ownerQuery = (owner: BrowserTabOwner): string | null =>
  owner.kind === 'issue'
    ? `issue=${encodeURIComponent(owner.issueId)}`
    : owner.kind === 'conversation'
      ? `conversation=${encodeURIComponent(owner.name)}`
      : null

async function discoveredListing(query: string, fetchImpl: typeof fetch): Promise<BrowserDevServerListing> {
  const body = (await readJson(await fetchImpl(`/api/browser/dev-servers?${query}`, { credentials: 'include' }))) as {
    servers?: unknown
    discovery?: unknown
    message?: unknown
    unreachable?: unknown
  } | null
  if (body === null || !Array.isArray(body.servers)) return EMPTY_LISTING
  const discovery = body.discovery === 'off' || body.discovery === 'unsupported' ? body.discovery : 'on'
  return {
    servers: body.servers as BrowserDevServer[],
    discovery,
    ...(typeof body.message === 'string' ? { message: body.message } : {}),
    unreachable: Array.isArray(body.unreachable) ? (body.unreachable as BrowserDevServerMachine[]) : [],
  }
}

const sameMachine = (a: BrowserDevServerMachine | null, b: BrowserDevServerMachine | null): boolean =>
  a === null ? b === null : b !== null && a.environmentId === b.environmentId

/** Discovered rows first; a workspace row on a port a discovered row of the same machine holds is dropped. */
export function mergeDevServerRows(
  discovered: readonly BrowserDevServer[],
  workspace: readonly BrowserDevServer[],
): BrowserDevServer[] {
  const kept = workspace.filter(
    (row) => row.port === null || !discovered.some((server) => server.port === row.port && sameMachine(server.machine, row.machine)),
  )
  return [...discovered, ...kept]
}

/** The owner's dev-server listing; a failed request yields what the other source answered. */
export async function loadBrowserDevServerListing(
  owner: BrowserTabOwner,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserDevServerListing> {
  const query = ownerQuery(owner)
  if (query === null) return EMPTY_LISTING
  const [listing, workspace] = await Promise.all([
    discoveredListing(query, fetchImpl).catch(() => EMPTY_LISTING),
    owner.kind === 'issue' ? loadWorkspaceRows(owner.issueId, fetchImpl).catch(() => []) : Promise.resolve([]),
  ])
  return { ...listing, servers: mergeDevServerRows(listing.servers, workspace) }
}

/** The discovered and configured rows of up to 10 issues in one request (PAN-7369); each row names its issue as `owner`. */
export async function loadIssuesDevServers(issueIds: readonly string[], fetchImpl: typeof fetch = fetch): Promise<BrowserDevServer[]> {
  if (issueIds.length === 0) return []
  return [...(await discoveredListing(`issues=${issueIds.map(encodeURIComponent).join(',')}`, fetchImpl)).servers]
}

const ownerKey = (owner: BrowserTabOwner): string =>
  owner.kind === 'issue' ? `issue:${owner.issueId}` : owner.kind === 'conversation' ? `conversation:${owner.name}` : 'floating'

/** The prefix of every dev-server list. */
export const BROWSER_DEV_SERVERS_KEY = ['browser-dev-servers'] as const
export const browserDevServersQueryKey = (owner: BrowserTabOwner) => [...BROWSER_DEV_SERVERS_KEY, ownerKey(owner)] as const
export const issuesDevServersQueryKey = (issueIds: readonly string[]) => [...BROWSER_DEV_SERVERS_KEY, 'issues', ...issueIds] as const

/**
 * D-13: a surface that shows the list refetches every 10 s and on window focus. Polling is opt-in
 * (`poll`), because each refetch is a listener scan: the new-tab page polls while mounted, the
 * omnibox only while its suggestions are open, the palette never.
 */
export const DEV_SERVERS_REFETCH_MS = 10_000

export function useBrowserDevServers(
  owner: BrowserTabOwner,
  options: { readonly poll?: boolean } = {},
): {
  readonly servers: readonly BrowserDevServer[]
  readonly loading: boolean
  readonly discovery: BrowserDevServerListing['discovery']
  readonly message: string | undefined
  readonly unreachable: readonly BrowserDevServerMachine[]
} {
  const enabled = owner.kind !== 'floating'
  const query = useQuery({
    queryKey: browserDevServersQueryKey(owner),
    queryFn: () => loadBrowserDevServerListing(owner),
    enabled,
    staleTime: 5_000,
    refetchInterval: options.poll === true ? DEV_SERVERS_REFETCH_MS : false,
    refetchOnWindowFocus: options.poll === true,
  })
  const listing = query.data ?? EMPTY_LISTING
  return {
    servers: listing.servers,
    loading: enabled && query.isLoading,
    discovery: listing.discovery,
    message: listing.message,
    unreachable: listing.unreachable,
  }
}

/** The URL a row opens: its readable label URL when it has one. */
export const devServerOpenUrl = (server: BrowserDevServer): string => server.labelUrl ?? server.url

const machineHost = (machine: BrowserDevServerMachine | null): BrowserExecutionHost =>
  machine === null ? { kind: 'local' } : { kind: 'linked', environmentId: machine.environmentId, label: machine.label }

const sameHost = (host: BrowserExecutionHost, machine: BrowserDevServerMachine | null): boolean =>
  machine === null ? host.kind === 'local' : host.kind === 'linked' && host.environmentId === machine.environmentId

export interface DevServerOpenTarget {
  readonly owner: BrowserTabOwner
  /** The tab the surface shows, or null when it shows none. */
  readonly snapshot: BrowserTabSnapshot | null
  /** Navigates the shown tab. */
  readonly navigate: (url: string) => void
  /** Shows another tab of the owner in the surface's pane. */
  readonly activateTab: (tabId: string) => void
}

/**
 * D-24: opens a row on its own machine. The shown tab navigates only when its execution host is
 * the row's machine; otherwise a new tab of the same owner opens with that execution host and
 * the pane switches to it.
 */
export async function openDevServer(
  server: BrowserDevServer,
  target: DevServerOpenTarget,
  open: typeof openBrowserTab = openBrowserTab,
): Promise<void> {
  const url = devServerOpenUrl(server)
  const host = target.snapshot?.executionHost ?? { kind: 'local' as const }
  if (target.snapshot !== null && sameHost(host, server.machine)) {
    target.navigate(url)
    return
  }
  const opened = await open({ owner: target.owner, url, executionHost: machineHost(server.machine) })
  target.activateTab(opened.tabId)
}

export type DevServerStopResult = { readonly ok: true } | { readonly ok: false; readonly message: string }

/** Stops a row's process (`POST /api/browser/dev-servers/stop`); a refusal carries the server's message. */
export async function stopBrowserDevServer(server: BrowserDevServer, fetchImpl: typeof fetch = fetch): Promise<DevServerStopResult> {
  if (server.pid === null || server.port === null) return { ok: false, message: 'This server has no process to stop.' }
  const response = await fetchImpl('/api/browser/dev-servers/stop', {
    method: 'POST',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({
      pid: server.pid,
      port: server.port,
      ...(server.machine === null ? {} : { environmentId: server.machine.environmentId }),
    }),
  })
  if (response.ok) return { ok: true }
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null
  return { ok: false, message: typeof body?.message === 'string' ? body.message : `The server answered ${response.status}.` }
}
