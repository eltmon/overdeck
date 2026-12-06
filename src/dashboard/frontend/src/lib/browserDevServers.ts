/**
 * The dev servers a browser tab owner is likely to open (PAN-6039 WI-36, D-14): the omnibox
 * and the new-tab page list them.
 *
 * An issue owner's servers come from its workspace (`GET /api/workspaces/:issueId`): the
 * services that have a URL, else the Frontend and API URLs. A conversation owner's come from
 * its preview ports (`GET /api/conversations/:name/preview-ports`) as `http://localhost:<port>`,
 * labelled with their service name. A floating owner has none and makes no request.
 * P11 replaces these sources with port discovery; `useBrowserDevServers` stays.
 */
import type { BrowserTabOwner } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'

export interface BrowserDevServer {
  readonly label: string
  readonly url: string
  /** The URL's explicit port, or null when it uses the scheme's default. */
  readonly port: number | null
}

interface WorkspaceBody {
  readonly frontendUrl?: unknown
  readonly apiUrl?: unknown
  readonly services?: unknown
}

interface PreviewPortsBody {
  readonly ports?: unknown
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

const devServer = (label: string, value: unknown): BrowserDevServer | null => {
  const url = httpUrl(value)
  if (url === null) return null
  const port = new URL(url).port
  return { label, url, port: port === '' ? null : Number(port) }
}

const readJson = async (response: Response): Promise<unknown> => (response.ok ? response.json().catch(() => null) : null)

async function issueDevServers(issueId: string, fetchImpl: typeof fetch): Promise<BrowserDevServer[]> {
  const body = (await readJson(
    await fetchImpl(`/api/workspaces/${encodeURIComponent(issueId)}`, { credentials: 'include' }),
  )) as WorkspaceBody | null
  if (body === null) return []
  const services = Array.isArray(body.services) ? (body.services as ReadonlyArray<{ name?: unknown; url?: unknown }>) : []
  const fromServices = services
    .map((service) => devServer(typeof service.name === 'string' ? service.name : 'Server', service.url))
    .filter((server): server is BrowserDevServer => server !== null)
  if (fromServices.length > 0) return fromServices
  return [devServer('Frontend', body.frontendUrl), devServer('API', body.apiUrl)].filter(
    (server): server is BrowserDevServer => server !== null,
  )
}

async function conversationDevServers(name: string, fetchImpl: typeof fetch): Promise<BrowserDevServer[]> {
  const body = (await readJson(
    await fetchImpl(`/api/conversations/${encodeURIComponent(name)}/preview-ports`, { credentials: 'include' }),
  )) as PreviewPortsBody | null
  const ports = Array.isArray(body?.ports) ? (body.ports as ReadonlyArray<{ port?: unknown; label?: unknown }>) : []
  return ports
    .filter((entry): entry is { port: number; label?: unknown } => Number.isInteger(entry.port) && (entry.port as number) > 0)
    .map((entry) => ({
      label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : `Port ${entry.port}`,
      url: `http://localhost:${entry.port}`,
      port: entry.port,
    }))
}

/** The owner's dev servers; a failed request yields none. */
export async function loadBrowserDevServers(
  owner: BrowserTabOwner,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserDevServer[]> {
  try {
    if (owner.kind === 'issue') return await issueDevServers(owner.issueId, fetchImpl)
    if (owner.kind === 'conversation') return await conversationDevServers(owner.name, fetchImpl)
    return []
  } catch {
    return []
  }
}

const ownerKey = (owner: BrowserTabOwner): string =>
  owner.kind === 'issue' ? `issue:${owner.issueId}` : owner.kind === 'conversation' ? `conversation:${owner.name}` : 'floating'

export function useBrowserDevServers(owner: BrowserTabOwner): {
  readonly servers: readonly BrowserDevServer[]
  readonly loading: boolean
} {
  const enabled = owner.kind !== 'floating'
  const query = useQuery({
    queryKey: ['browser-dev-servers', ownerKey(owner)],
    queryFn: () => loadBrowserDevServers(owner),
    enabled,
    staleTime: 30_000,
  })
  return { servers: query.data ?? [], loading: enabled && query.isLoading }
}
