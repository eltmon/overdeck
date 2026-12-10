// The wiki tab's RPC seam (PAN-6388). pan.wikiRoots and pan.wikiIndex go
// through this module, in the style of components/explorer/explorer-rpc.ts.

import { WS_METHODS, type WikiIndexResult, type WikiRootsResult } from '@overdeck/contracts'

import { getTransport, type PanRpcProtocolClient } from '../../lib/wsTransport'

/** The wikis of an explorer root (three folder levels deep, plus the project's bundle). */
export function wikiRoots(rootId: string): Promise<WikiRootsResult> {
  return getTransport().request((client) => (client as PanRpcProtocolClient)[WS_METHODS.wikiRoots]({ rootId }))
}

/** The scan of one wiki: kind, pages, links and reading path. */
export function wikiIndex(rootId: string, basePath: string): Promise<WikiIndexResult> {
  return getTransport().request((client) =>
    (client as PanRpcProtocolClient)[WS_METHODS.wikiIndex]({ rootId, basePath }),
  )
}
