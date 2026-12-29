/**
 * What can start, in which order, and what is in each other's way (PAN-7198).
 * Pure functions over a plan document. `read` gives the status of an item, live
 * or from the file (`liveStatus.ts`). A plan may have no `edges`, and an item no
 * ID: it is then named by its position, `@0`, as on the dependency map.
 */
import { checkOwnership, type OwnershipVerdict } from '../../../../../../../packages/xbrief/ownership.mjs';

export interface ReadinessItem {
  id?: string;
  status: string;
  metadata?: { files_scope?: unknown; files_scope_confidence?: unknown; [key: string]: unknown };
}

export interface ReadinessPlan {
  plan: { items: ReadinessItem[]; edges?: Array<{ from: string; to: string; type: string }> };
}

type ReadStatus = (item: ReadinessItem) => string;

/** Two items that should not be worked on at the same time. */
export interface ReadinessConflict {
  itemIds: [string, string];
  sharedFiles: string[];
  reason: 'file_overlap' | 'low_confidence';
}

export interface ReadinessVerdict {
  /** The IDs that can start together, wave after wave. */
  waves: string[][];
  conflicts: ReadinessConflict[];
  /** What the items own and assume about each other, and what does not fit together (PAN-7864). */
  ownership: OwnershipVerdict;
}

export interface PlanProgressSummary {
  completed: number;
  total: number;
  percent: number;
  happeningNow: number;
  ready: number;
  waiting: number;
  lanes: number;
}

const FINISHED = new Set(['completed', 'cancelled']);
const RUNNING = new Set(['running', 'in_progress']);

const withKeys = (doc: ReadinessPlan) => doc.plan.items.map((item, index) => ({ item, key: item.id ?? `@${index}` }));
const blockingEdges = (doc: ReadinessPlan) => (doc.plan.edges ?? []).filter((edge) => edge.type === 'blocks');

function scopeOf(item: ReadinessItem): string[] {
  const scope = item.metadata?.files_scope;
  return Array.isArray(scope) ? scope.filter((entry): entry is string => typeof entry === 'string') : [];
}

function sharedScopeFiles(left: ReadinessItem, right: ReadinessItem): string[] {
  const other = new Set(scopeOf(right));
  return [...new Set(scopeOf(left).filter((path) => other.has(path)))].sort();
}

/** `ids` in waves: each wave starts when the ones before it are finished. IDs in a cycle are in no wave. */
function wavesOf(ids: readonly string[], finished: ReadonlySet<string>, doc: ReadinessPlan): string[][] {
  const inDegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map(ids.map((id) => [id, [] as string[]]));
  for (const edge of blockingEdges(doc)) {
    if (!inDegree.has(edge.to) || finished.has(edge.from)) continue;
    inDegree.set(edge.to, inDegree.get(edge.to)! + 1);
    outgoing.get(edge.from)?.push(edge.to);
  }
  const waves: string[][] = [];
  let current = ids.filter((id) => inDegree.get(id) === 0);
  while (current.length > 0) {
    waves.push(current);
    const next: string[] = [];
    for (const id of current) {
      for (const child of outgoing.get(id) ?? []) {
        const degree = inDegree.get(child)! - 1;
        inDegree.set(child, degree);
        if (degree === 0) next.push(child);
      }
    }
    current = next;
  }
  return waves;
}

/** The waves of the items that are still open, the pairs that share files, and the ownership conflicts. */
export function buildReadinessVerdict(doc: ReadinessPlan, read: ReadStatus): ReadinessVerdict {
  const entries = withKeys(doc);
  const finished = new Set(entries.filter(({ item }) => FINISHED.has(read(item))).map(({ key }) => key));
  const open = entries.filter(({ item, key }) => !finished.has(key) && !RUNNING.has(read(item)) && read(item) !== 'blocked');

  const conflicts: ReadinessConflict[] = [];
  entries.forEach((left, index) => {
    for (const right of entries.slice(index + 1)) {
      const sharedFiles = sharedScopeFiles(left.item, right.item);
      const unsure = [left, right].some(({ item }) => item.metadata?.files_scope_confidence === 'low');
      if (sharedFiles.length === 0 && !unsure) continue;
      conflicts.push({ itemIds: [left.key, right.key], sharedFiles, reason: unsure ? 'low_confidence' : 'file_overlap' });
    }
  });
  return { waves: wavesOf(open.map(({ key }) => key), finished, doc), conflicts, ownership: checkOwnership(doc, read) };
}

/** How far the plan is. */
export function summarizePlan(doc: ReadinessPlan, read: ReadStatus): PlanProgressSummary {
  const entries = withKeys(doc);
  const finished = new Set(entries.filter(({ item }) => FINISHED.has(read(item))).map(({ key }) => key));
  const active = entries.filter(({ key }) => !finished.has(key));
  const activeIds = new Set(active.map(({ key }) => key));
  const waitingOnEdges = new Set(
    blockingEdges(doc).filter((edge) => activeIds.has(edge.to) && !finished.has(edge.from)).map((edge) => edge.to),
  );
  const happeningNow = active.filter(({ item }) => RUNNING.has(read(item))).length;
  const waiting = active.filter(({ item, key }) => (
    !RUNNING.has(read(item)) && (read(item) === 'blocked' || waitingOnEdges.has(key))
  )).length;
  const completed = entries.filter(({ item }) => read(item) === 'completed').length;
  const waves = wavesOf([...activeIds], finished, doc);
  return {
    completed,
    total: entries.length,
    percent: entries.length === 0 ? 0 : Math.round((completed / entries.length) * 100),
    happeningNow,
    ready: active.length - happeningNow - waiting,
    waiting,
    // A cycle leaves items in no wave. Something is still to do then, so say at least one.
    lanes: active.length === 0 ? 0 : Math.max(1, waves.length),
  };
}
