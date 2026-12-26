/**
 * PAN-5846 WI-2: the pure disk breakdown builder.
 *
 * Turns the collector's latest measured sources into the ranked
 * `DiskBreakdownSnapshot` the Resources page shows. It decides which entries
 * are protected (never given an action, D12a), which reclaim action each
 * entry keeps (D9, D10, D11), and how many bytes that action frees (D17).
 * No I/O: the collector (`disk-breakdown-service.ts`) does all measuring.
 */
import type {
  DiskBreakdownCollectorStatus,
  DiskBreakdownEntry,
  DiskBreakdownFilesystem,
  DiskBreakdownKind,
  DiskBreakdownSnapshot,
  ResourceActionId,
} from '@overdeck/contracts';

/** Exact reasons shown beside a protected entry. */
export const PROTECTED_REASONS = {
  conversations: 'Conversation history. Overdeck never deletes it.',
  overdeckAgents: 'Agent state and transcripts. Overdeck never deletes it.',
  resticCache: 'Backup cache. Deleting it forces a full re-read of the repository.',
  panDir: 'Plans, specs and backlog state in the project repo.',
} as const;

/** A worktree whose `.venv` is at least this large also gets its own `venv:` entry. */
export const VENV_ENTRY_MIN_BYTES = 100 * 1e6;

/** One source's latest read, as the collector keeps it. */
export interface MeasuredSource {
  id: string;
  kind: DiskBreakdownKind;
  label: string;
  path: string | null;
  /** Disk usage (`du -k` blocks × 1024), or the Docker size sum. */
  bytes: number;
  newestChange: string | null;
  measuredAt: string;
  stale: boolean;
  issueId?: string | null;
  /** Workspace sources: the top-level `node_modules` and `.venv` children. */
  nodeModulesBytes?: number | null;
  venvBytes?: number | null;
  /** Workspace sources: newest change under `.venv`, from the same `du -d 1` read. */
  venvNewestChange?: string | null;
  /** Workspace sources: link-count-1 bytes of `<worktree>/.venv` (D17). */
  venvUnsharedBytes?: number | null;
  /** Cache sources: link-count-1 bytes of the cache dir (D17). */
  unsharedBytes?: number | null;
  /** Docker sources: items the prune removes. */
  count?: number | null;
  candidateAction?: ResourceActionId | null;
  /** Docker volumes that outlived their workspace: when they go, or null when only a person removes them. */
  keptUntil?: string | null;
}

export interface ProtectedRoot {
  realPath: string;
  reason: string;
}

export interface DiskBreakdownBuildInput {
  filesystem: DiskBreakdownFilesystem | null;
  sources: readonly MeasuredSource[];
  protectedRoots: readonly ProtectedRoot[];
  closedIssueIds: ReadonlySet<string>;
  toolsAvailable: { npm: boolean; bun: boolean; uv: boolean };
  /** `collectors.docker.ok` is the "Docker collector works" flag the Docker actions need. */
  collectors: { filesystem: DiskBreakdownCollectorStatus; docker: DiskBreakdownCollectorStatus };
  /** Docker server major version; null when unknown (then `reclaim-docker-volumes` is not offered). */
  dockerServerMajor: number | null;
  /** ISO time of this build. */
  now: string;
}

/** True when `path` equals `root` or lies inside it. */
export function isPathInside(path: string, root: string): boolean {
  if (path === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return path.startsWith(prefix);
}

function protectedRootOf(path: string | null, roots: readonly ProtectedRoot[]): ProtectedRoot | null {
  if (path === null) return null;
  return roots.find((root) => isPathInside(path, root.realPath)) ?? null;
}

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

/** Rule 5: a worktree with a large `.venv` also yields a `venv:` source. */
function venvSourceOf(source: MeasuredSource): MeasuredSource | null {
  if (source.kind !== 'workspace' || source.path === null) return null;
  const venvBytes = source.venvBytes ?? null;
  if (venvBytes === null || venvBytes < VENV_ENTRY_MIN_BYTES) return null;
  const path = `${source.path.replace(/\/+$/, '')}/.venv`;
  const issueId = source.issueId ?? null;
  return {
    id: `venv:${path}`,
    kind: 'venv',
    label: `${issueId ?? baseName(source.path)} .venv`,
    path,
    bytes: venvBytes,
    newestChange: source.venvNewestChange ?? null,
    measuredAt: source.measuredAt,
    stale: source.stale,
    issueId,
    unsharedBytes: source.venvUnsharedBytes ?? null,
    candidateAction: 'reclaim-venv',
  };
}

function keepsAction(action: ResourceActionId, source: MeasuredSource, closedIssue: boolean, input: DiskBreakdownBuildInput): boolean {
  switch (action) {
    case 'reclaim-venv':
      return closedIssue;
    case 'reclaim-docker-volumes':
      return input.collectors.docker.ok && !source.stale && source.bytes > 0
        && input.dockerServerMajor !== null && input.dockerServerMajor >= 23;
    case 'remove-kept-volume':
      return input.collectors.docker.ok && !source.stale;
    case 'reclaim-docker-images':
    case 'reclaim-docker-build-cache':
      return input.collectors.docker.ok && !source.stale && source.bytes > 0;
    case 'reclaim-cache-npm':
      return input.toolsAvailable.npm;
    case 'reclaim-cache-bun':
      return input.toolsAvailable.bun;
    case 'reclaim-cache-uv':
      return input.toolsAvailable.uv;
    default:
      return false;
  }
}

function toEntry(source: MeasuredSource, input: DiskBreakdownBuildInput): DiskBreakdownEntry {
  const { kind } = source;
  const issueId = source.issueId ?? null;
  const closedIssue = issueId !== null && input.closedIssueIds.has(issueId);
  // Rules 1 and 2: a protected root, or anything inside one, never carries an action (D12a).
  const root = protectedRootOf(source.path, input.protectedRoots);
  const isProtected = kind === 'protected' || root !== null;

  // Rule 4: the candidate action survives only its keep rule.
  let actionId: ResourceActionId | null = null;
  const candidate = source.candidateAction ?? null;
  if (!isProtected && candidate !== null && keepsAction(candidate, source, closedIssue, input)) actionId = candidate;

  // Rule 6: bytes the action frees; a venv or cache with no unshared measure yet offers nothing.
  let reclaimBytes: number | null = null;
  if (actionId !== null) {
    reclaimBytes = kind === 'docker' ? source.bytes : (source.unsharedBytes ?? null);
    if (reclaimBytes === null) actionId = null;
  }

  const isWorkspace = kind === 'workspace';
  return {
    id: source.id,
    kind,
    label: source.label,
    path: source.path,
    bytes: source.bytes,
    newestChange: source.newestChange,
    measuredAt: source.measuredAt,
    stale: source.stale,
    protected: isProtected,
    protectedReason: isProtected ? (root?.reason ?? null) : null,
    actionId,
    issueId,
    ...(source.keptUntil !== undefined ? { keptUntil: source.keptUntil } : {}),
    closedIssue,
    reclaimBytes,
    count: source.count ?? null,
    nodeModulesBytes: isWorkspace ? (source.nodeModulesBytes ?? null) : null,
    venvBytes: isWorkspace ? (source.venvBytes ?? null) : null,
  };
}

/** Build the ranked breakdown from the latest measured sources (rules 1–7, PRD WI-2). */
export function buildDiskBreakdown(input: DiskBreakdownBuildInput): DiskBreakdownSnapshot {
  const entries: DiskBreakdownEntry[] = [];
  for (const source of input.sources) {
    entries.push(toEntry(source, input));
    const venv = venvSourceOf(source);
    if (venv) entries.push(toEntry(venv, input));
  }
  // Rule 7: largest first; ties keep a stable order by id.
  entries.sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id));
  return {
    filesystem: input.filesystem,
    entries,
    measuredBytes: entries.reduce((sum, entry) => (entry.kind === 'venv' ? sum : sum + entry.bytes), 0),
    reclaimableBytes: entries.reduce((sum, entry) => (entry.actionId === null || entry.keptUntil !== undefined ? sum : sum + (entry.reclaimBytes ?? 0)), 0),
    collectors: input.collectors,
    updatedAt: input.now,
  };
}
