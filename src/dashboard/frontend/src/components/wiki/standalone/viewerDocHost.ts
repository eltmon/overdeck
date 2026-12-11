// The standalone wiki viewer's doc host (PAN-6403 D4, D9). Link targets and
// assets come from the viewer server's /api routes; remote images are dropped
// and absolute file paths stay text, because the page may reach only its own
// origin. The root id is ignored: the viewer serves one wiki.

import type { DocHost, DocLinkKind } from '../../chat/docHost'

export const VIEWER_ROOT_ID = 'viewer:wiki'

const cache = new Map<string, Promise<DocLinkKind>>()
const listeners = new Set<() => void>()
let revision = 0

export function viewerAssetUrl(wikiPath: string): string {
  return `/api/asset?path=${encodeURIComponent(wikiPath)}`
}

async function fetchKind(path: string): Promise<DocLinkKind> {
  const response = await fetch(`/api/stat?path=${encodeURIComponent(path)}`)
  if (!response.ok) return 'missing'
  const body = (await response.json()) as { kind?: unknown }
  return body.kind === 'file' || body.kind === 'dir' ? body.kind : 'missing'
}

/** The standalone viewer's doc host (PAN-6403): everything comes from the viewer server. */
export const viewerDocHost: DocHost = {
  linkTarget(_rootId, path) {
    const cached = cache.get(path)
    if (cached) return cached
    const pending = fetchKind(path)
    cache.set(path, pending)
    return pending
  },
  assetUrl: (_rootId, path) => viewerAssetUrl(path),
  externalAssets: false,
  resolvesFilePaths: false,
  subscribe(onChange) {
    listeners.add(onChange)
    return () => {
      listeners.delete(onChange)
    }
  },
  revision: () => revision,
}

/** Forget link-target answers and tell mounted links to check again, so files added since are found. */
export function clearViewerLinkCache(): void {
  cache.clear()
  revision += 1
  for (const listener of listeners) listener()
}
