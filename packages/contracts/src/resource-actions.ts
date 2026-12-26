/**
 * PAN-5845: the Resources page action catalog — every action id, its `pan`
 * verb and REST door, and the wire types of the resource action door
 * (preview → confirm token → execute). Siblings #5903–#5906 append ids.
 * PAN-5846 appends the seven disk reclaim ids.
 */
export const RESOURCE_ACTION_PREVIEW_ENDPOINT = '/api/resources/actions/preview';
export const RESOURCE_ACTION_EXECUTE_ENDPOINT = '/api/resources/actions/execute';

export const RESOURCE_ACTION_IDS = [
  'agent-stop',
  'agent-release',
  'finished-release-all',
  'reclaim-docker-volumes',
  'reclaim-docker-images',
  'reclaim-docker-build-cache',
  'reclaim-venv',
  'remove-kept-volume',
  'reclaim-cache-npm',
  'reclaim-cache-bun',
  'reclaim-cache-uv',
] as const;
export type ResourceActionId = (typeof RESOURCE_ACTION_IDS)[number];

export interface ResourceActionCatalogEntry {
  readonly id: ResourceActionId;
  /** The `pan` verb, without the leading `pan`. */
  readonly panVerb: string;
  /** True when the action takes one target (a pane id, agent id or conversation name; for `reclaim-venv` a breakdown entry id, issue id or path; for `remove-kept-volume` an entry id or volume name). */
  readonly takesTarget: boolean;
}

export const RESOURCE_ACTION_CATALOG: Readonly<Record<ResourceActionId, ResourceActionCatalogEntry>> = {
  'agent-stop': { id: 'agent-stop', panVerb: 'resources stop', takesTarget: true },
  'agent-release': { id: 'agent-release', panVerb: 'resources release', takesTarget: true },
  'finished-release-all': { id: 'finished-release-all', panVerb: 'resources release-finished', takesTarget: false },
  'reclaim-docker-volumes': { id: 'reclaim-docker-volumes', panVerb: 'resources prune-volumes', takesTarget: false },
  'reclaim-docker-images': { id: 'reclaim-docker-images', panVerb: 'resources prune-images', takesTarget: false },
  'reclaim-docker-build-cache': { id: 'reclaim-docker-build-cache', panVerb: 'resources prune-build-cache', takesTarget: false },
  'reclaim-venv': { id: 'reclaim-venv', panVerb: 'resources delete-venv', takesTarget: true },
  'remove-kept-volume': { id: 'remove-kept-volume', panVerb: 'resources remove-kept-volume', takesTarget: true },
  'reclaim-cache-npm': { id: 'reclaim-cache-npm', panVerb: 'resources clean-npm-cache', takesTarget: false },
  'reclaim-cache-bun': { id: 'reclaim-cache-bun', panVerb: 'resources clean-bun-cache', takesTarget: false },
  'reclaim-cache-uv': { id: 'reclaim-cache-uv', panVerb: 'resources clean-uv-cache', takesTarget: false },
};

export function isResourceActionId(value: unknown): value is ResourceActionId {
  return typeof value === 'string' && (RESOURCE_ACTION_IDS as readonly string[]).includes(value);
}

export interface ResourceActionRequestItem { action: ResourceActionId; target?: string }
export interface ResourceActionPreviewRequest { items: ResourceActionRequestItem[] }

export interface ResourceActionPreviewItem {
  action: ResourceActionId;
  /** Unique per preview: the pane id for pane actions, the breakdown entry id for disk actions. */
  targetId: string;
  /** null when the target is not a terminal pane. */
  paneId: string | null;
  label: string;
  refusal: string | null;
  ramBytes: number | null;
  /** Bytes on disk this item frees; null when it frees no disk. */
  diskBytes: number | null;
  /** HeldAgent.lastActivity (D22). */
  lastActivity: string | null;
}

export interface ResourceActionPreview {
  title: string;
  confirmLabel: string;
  items: ResourceActionPreviewItem[];
  whatHappens: string[];
  /** Sum of measured RAM over non-refused items. */
  ramBytesFreed: number;
  /** Non-refused pane items whose RAM is not measured (a non-pane target holds no RAM). */
  unmeasuredCount: number;
  /** Sum of diskBytes over non-refused items (PAN-5846). */
  diskBytesFreed: number;
  /** null when no item can run. */
  confirmToken: string | null;
  expiresAt: string | null;
}

export interface ResourceActionExecuteRequest { confirmToken: string }
export type ResourceActionOutcome = 'done' | 'refused' | 'gone' | 'failed';
export interface ResourceActionExecuteItem {
  action: ResourceActionId;
  targetId: string;
  /** null when the target is not a terminal pane. */
  paneId: string | null;
  label: string;
  outcome: ResourceActionOutcome;
  error?: string;
}
export interface ResourceActionExecuteResult { ok: boolean; items: ResourceActionExecuteItem[] }
