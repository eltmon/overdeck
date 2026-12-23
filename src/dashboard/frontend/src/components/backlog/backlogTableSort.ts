import type { SequenceNode } from './BacklogDAG';

export type BacklogSortKey = 'rank' | 'issue' | 'title' | 'why' | 'size' | 'condition' | 'gate' | 'score' | 'ready';
export type SortDirection = 'asc' | 'desc';
export interface BacklogSort {
  key: BacklogSortKey;
  direction: SortDirection;
}

export const DEFAULT_BACKLOG_SORT: BacklogSort = { key: 'rank', direction: 'asc' };

const SIZE_ORDER: Record<string, number> = { XS: 0, S: 1, M: 2, L: 3, XL: 4 };
const SIZE_UNKNOWN = 5;

const CONDITION_ORDER: Record<string, number> = { ok: 0, 'needs-refinement': 1, stale: 2 };
const CONDITION_UNKNOWN = 3;

const GATE_PROMOTE = 0;
const GATE_AUTO = 1;
const GATE_UNKNOWN = 2;
const GATE_VETO = 3;
const GATE_PROMOTE_VALUES = new Set(['promote', 'ready']);
const GATE_VETO_VALUES = new Set(['vetoed', 'blocked']);

const ISSUE_COLLATOR = new Intl.Collator(undefined, { numeric: true });
const WHY_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' });

function gateRank(gate: string): number {
  if (GATE_PROMOTE_VALUES.has(gate)) return GATE_PROMOTE;
  if (gate === 'auto') return GATE_AUTO;
  if (GATE_VETO_VALUES.has(gate)) return GATE_VETO;
  return GATE_UNKNOWN;
}

/** D2: score starts descending, everything else ascending. */
export function firstDirection(key: BacklogSortKey): SortDirection {
  return key === 'score' ? 'desc' : 'asc';
}

/** D2: same key flips direction; new key → { key, firstDirection(key) }. */
export function nextSort(current: BacklogSort, clicked: BacklogSortKey): BacklogSort {
  if (current.key === clicked) {
    return { key: clicked, direction: current.direction === 'asc' ? 'desc' : 'asc' };
  }
  return { key: clicked, direction: firstDirection(clicked) };
}

/** 0 = ready label, 1 = planned without ready label, 2 = rest. Missing state → 2. */
export function readinessTier(node: Pick<SequenceNode, 'state'>): 0 | 1 | 2 {
  if (node.state?.ready) return 0;
  if (node.state?.planned) return 1;
  return 2;
}

function compareByKey(key: BacklogSortKey, a: SequenceNode, b: SequenceNode): number {
  switch (key) {
    case 'rank':
      return a.rank - b.rank;
    case 'score':
      return a.score - b.score;
    case 'issue':
      return ISSUE_COLLATOR.compare(a.issueId, b.issueId);
    case 'title':
      return WHY_COLLATOR.compare(a.title ?? a.issueId, b.title ?? b.issueId);
    case 'why':
      return WHY_COLLATOR.compare(a.why, b.why);
    case 'size':
      return (SIZE_ORDER[a.size] ?? SIZE_UNKNOWN) - (SIZE_ORDER[b.size] ?? SIZE_UNKNOWN);
    case 'condition':
      return (CONDITION_ORDER[a.condition] ?? CONDITION_UNKNOWN) - (CONDITION_ORDER[b.condition] ?? CONDITION_UNKNOWN);
    case 'gate':
      return gateRank(a.gate) - gateRank(b.gate);
    case 'ready':
      return readinessTier(a) - readinessTier(b);
    default:
      return 0;
  }
}

const INTERLEAVED_KEYS: ReadonlySet<BacklogSortKey> = new Set(['issue', 'title']);
const newestFirst = (a: SequenceNode, b: SequenceNode) => ISSUE_COLLATOR.compare(b.issueId, a.issueId);

/** Returns a new array; never mutates input. Unranked rows: D-4 (PAN-6981). */
export function sortBacklogNodes(nodes: readonly SequenceNode[], sort: BacklogSort): SequenceNode[] {
  const multiplier = sort.direction === 'asc' ? 1 : -1;
  const interleaved = INTERLEAVED_KEYS.has(sort.key);
  return [...nodes].sort((a, b) => {
    const aUnranked = a.unranked === true;
    const bUnranked = b.unranked === true;
    if (!interleaved && aUnranked !== bUnranked) return aUnranked ? 1 : -1;
    if (!interleaved && aUnranked && bUnranked) return newestFirst(a, b);
    const primary = compareByKey(sort.key, a, b) * multiplier;
    if (primary !== 0) return primary;
    if (aUnranked !== bUnranked) return aUnranked ? 1 : -1;
    if (aUnranked) return newestFirst(a, b);
    return a.rank - b.rank;
  });
}

export type BacklogSortPreset = 'pickup' | 'newest' | 'oldest' | 'title' | 'size' | 'score';

export const BACKLOG_SORT_PRESETS: ReadonlyArray<{ id: BacklogSortPreset; label: string; sort: BacklogSort }> = [
  { id: 'pickup', label: 'Pickup order', sort: { key: 'rank', direction: 'asc' } },
  { id: 'newest', label: 'Newest issue first', sort: { key: 'issue', direction: 'desc' } },
  { id: 'oldest', label: 'Oldest issue first', sort: { key: 'issue', direction: 'asc' } },
  { id: 'title', label: 'Title', sort: { key: 'title', direction: 'asc' } },
  { id: 'size', label: 'Size', sort: { key: 'size', direction: 'asc' } },
  { id: 'score', label: 'Score', sort: { key: 'score', direction: 'desc' } },
];

export const BACKLOG_SORT_KEY_LABELS: Record<BacklogSortKey, string> = {
  rank: 'Rank', issue: 'Issue', title: 'Title', why: 'Why', size: 'Size', condition: 'Condition', gate: 'Gate', score: 'Score', ready: 'Pickup',
};

/** The preset matching `sort`, or null for a sort only a column header can set. */
export function sortPresetOf(sort: BacklogSort): BacklogSortPreset | null {
  return BACKLOG_SORT_PRESETS.find((preset) => preset.sort.key === sort.key && preset.sort.direction === sort.direction)?.id ?? null;
}

const BACKLOG_SORT_KEYS: ReadonlySet<string> = new Set(Object.keys(BACKLOG_SORT_KEY_LABELS));

/** A stored value back to a BacklogSort; null when it is not one (unknown key or direction, wrong type). */
export function parseBacklogSort(value: unknown): BacklogSort | null {
  if (typeof value !== 'object' || value === null) return null;
  const { key, direction } = value as Record<string, unknown>;
  if (typeof key !== 'string' || !BACKLOG_SORT_KEYS.has(key)) return null;
  if (direction !== 'asc' && direction !== 'desc') return null;
  return { key: key as BacklogSortKey, direction };
}
