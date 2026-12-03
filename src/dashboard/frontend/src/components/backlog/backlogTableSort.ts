import type { SequenceNode } from './BacklogDAG';

export type BacklogSortKey = 'rank' | 'issue' | 'why' | 'size' | 'condition' | 'gate' | 'score' | 'ready';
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

/** Returns a new array; never mutates input. Ties → rank ascending in both directions. */
export function sortBacklogNodes(nodes: readonly SequenceNode[], sort: BacklogSort): SequenceNode[] {
  const multiplier = sort.direction === 'asc' ? 1 : -1;
  return [...nodes].sort((a, b) => {
    const primary = compareByKey(sort.key, a, b) * multiplier;
    if (primary !== 0) return primary;
    return a.rank - b.rank;
  });
}
