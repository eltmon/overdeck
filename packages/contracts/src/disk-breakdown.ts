/**
 * PAN-5846: the Resources page disk breakdown — what fills the filesystem that
 * holds the Overdeck home, ranked, with the reclaim action each entry offers.
 * Carried in `GET /api/resources` as `diskBreakdown`.
 */
import type { ResourceActionId } from './resource-actions'

export type DiskBreakdownKind = 'workspace' | 'venv' | 'docker' | 'cache' | 'overdeck' | 'protected'

export interface DiskBreakdownEntry {
  /** Stable across reads, e.g. `docker:volumes-anonymous`, `cache:bun`, `workspace:<absPath>`. */
  id: string
  kind: DiskBreakdownKind
  label: string
  /** Absolute path; null for Docker entries. */
  path: string | null
  bytes: number
  /** ISO time of the newest change under the entry; null when unknown. */
  newestChange: string | null
  /** ISO time of the read these bytes come from. */
  measuredAt: string
  /** The last read failed; bytes are from measuredAt. */
  stale: boolean
  protected: boolean
  protectedReason: string | null
  actionId: ResourceActionId | null
  issueId: string | null
  /** PAN-7308: set for a Docker volume that outlived its workspace: the ISO time at which Overdeck removes it, or null when only a person does. */
  keptUntil?: string | null
  closedIssue: boolean
  /** Bytes the entry's action frees: `bytes` for Docker, link-count-1 bytes for .venv and npm/bun/uv caches; null without an action. */
  reclaimBytes: number | null
  /** Docker entries: items the prune removes. */
  count: number | null
  /** Workspace entries only. */
  nodeModulesBytes: number | null
  venvBytes: number | null
}

export interface DiskBreakdownFilesystem {
  path: string
  mount: string
  totalBytes: number
  usedBytes: number
  freeBytes: number
  usedPercent: number
  measuredAt: string
}

export interface DiskBreakdownCollectorStatus {
  ok: boolean
  error: string | null
  lastReadAt: string | null
}

export interface DiskBreakdownSnapshot {
  filesystem: DiskBreakdownFilesystem | null
  /** Sorted by bytes, largest first. */
  entries: DiskBreakdownEntry[]
  /** Sum of entry bytes, excluding `venv` entries (they are inside their workspace). */
  measuredBytes: number
  /** Sum of reclaimBytes of entries with a non-null actionId, without the volumes kept for their data. */
  reclaimableBytes: number
  collectors: { filesystem: DiskBreakdownCollectorStatus; docker: DiskBreakdownCollectorStatus }
  updatedAt: string
}
