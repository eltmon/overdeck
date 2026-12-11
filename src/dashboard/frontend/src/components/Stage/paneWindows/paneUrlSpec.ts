/**
 * The tab a pane window shows, carried in its URL (`?spec=`), so a window the
 * desktop app reloads on a new origin, or one opened from a saved link, can
 * restore its tab when the new origin's storage does not hold it (PAN-6404 D9, D10).
 *
 * The URL is untrusted input: only read-only views of the dashboard's own data
 * restore, and only the fields listed here are kept. A Browser or terminal tab
 * never restores from a URL, nor does any field that would start work, open a
 * site or name a conversation (NFR-3).
 */
import type { PaneSpec, PaneType } from '../../../lib/panesStore'

/** Pane types a URL may restore: read-only views of the dashboard's own data (PAN-6404 D9). */
export const RESTORABLE_PANE_TYPES: ReadonlySet<PaneType> = new Set<PaneType>([
  'code', 'editor', 'docs', 'plan', 'commits', 'wiki', 'home', 'issue', 'agent',
])

/** The only fields kept from an untrusted spec. */
export const RESTORABLE_FIELDS = [
  'paneType', 'label', 'isPermanent', 'issueId', 'agentId', 'docFilePath', 'editorFilePath',
  'explorerRootId', 'explorerPath', 'explorerView', 'explorerRevealSlug',
  'wikiRootId', 'wikiBasePath', 'wikiKind', 'wikiPath', 'wikiBundle',
] as const satisfies readonly (keyof PaneSpec)[]

const MAX_STRING = 2000
/** These read `pane.issueId`; without it a restored tab would read the popout deck's key. */
const NEEDS_ISSUE: ReadonlySet<PaneType> = new Set<PaneType>(['issue', 'docs', 'plan', 'commits'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}

/** A clean PaneSpec from untrusted input, or null. */
export function restorablePaneSpec(raw: unknown): PaneSpec | null {
  if (!isPlainObject(raw)) return null
  const { paneType, label } = raw
  if (typeof paneType !== 'string' || !RESTORABLE_PANE_TYPES.has(paneType as PaneType)) return null
  if (typeof label !== 'string') return null
  const spec: Record<string, string | number | boolean> = {}
  for (const field of RESTORABLE_FIELDS) {
    const value = raw[field]
    if (typeof value === 'string') {
      if (value.length > MAX_STRING) return null
      spec[field] = value
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      spec[field] = value
    }
  }
  if (paneType === 'agent' && !spec.agentId) return null
  if (NEEDS_ISSUE.has(paneType as PaneType) && !spec.issueId) return null
  return spec as unknown as PaneSpec
}

/** The `?spec=` value for a tab; null when the tab may not restore from a URL. */
export function encodePaneSpec(spec: PaneSpec): string | null {
  const clean = restorablePaneSpec(spec)
  return clean ? JSON.stringify(clean) : null
}

/** The tab a `?spec=` value names, or null for anything not restorable. */
export function decodePaneSpec(param: string | null): PaneSpec | null {
  if (!param) return null
  try {
    return restorablePaneSpec(JSON.parse(param))
  } catch {
    return null
  }
}
