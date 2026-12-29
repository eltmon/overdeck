/**
 * The state of each expected behavior of a plan (PAN-7863). The same rule as
 * `behaviorRows` in src/lib/xbrief/expected-behaviors.ts, which the frontend
 * cannot import; tests/unit/xbrief/expected-behavior-parity.test.ts compares the
 * two. `read` gives the status of an item, live or from the file (`liveStatus.ts`).
 */
export interface BehaviorItem {
  id?: string;
  title?: string;
  status: string;
  metadata?: { kind?: unknown; deferred?: unknown; scenario?: unknown; [key: string]: unknown };
  items?: BehaviorItem[];
  subItems?: BehaviorItem[];
}

export interface BehaviorView {
  /** Its position in `plan.metadata.expectedBehaviors`. */
  index: number;
  id: string;
  expected: string;
  basis: 'explicit' | 'inferred';
  source: { type: 'request'; quote: string } | { type: 'scenario'; id: string };
  foundBy: 'planner' | 'critic';
  state: 'covered' | 'excluded' | 'open';
  /** The criterion, or else the item, that covers it. */
  owner?: { id: string; title: string };
  reason?: string;
  added?: true;
}

type Json = Record<string, unknown>;
type ReadStatus = (item: BehaviorItem) => string;

const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const childrenOf = (item: BehaviorItem) => item.items ?? item.subItems ?? [];

function sourceOf(raw: unknown): BehaviorView['source'] | null {
  if (!isRecord(raw)) return null;
  if (raw.type === 'request' && isText(raw.quote)) return { type: 'request', quote: raw.quote };
  if (raw.type === 'scenario' && isText(raw.id)) return { type: 'scenario', id: raw.id };
  return null;
}

function decisionIsValid(raw: unknown): boolean {
  if (raw === undefined) return true;
  if (!isRecord(raw)) return false;
  if (raw.type === 'excluded') return true;
  return raw.type === 'covered' && isText(raw.item)
    && (raw.criterion === undefined || isText(raw.criterion))
    && (raw.added === undefined || raw.added === true);
}

/** One view per well-formed entry, in plan order, and how many entries cannot be read. */
export function expectedBehaviors(
  doc: { plan: { items: BehaviorItem[]; metadata?: Json } },
  read: ReadStatus = (item) => item.status,
): { behaviors: BehaviorView[]; unreadable: number } {
  const active = (item: BehaviorItem) => !['cancelled', 'deferred'].includes(read(item)) && item.metadata?.deferred !== true;
  const items = doc.plan.items.filter(active);
  const criteriaOf = (item: BehaviorItem) => childrenOf(item).filter((child) => child.metadata?.kind === 'acceptance_criterion' && active(child));
  const named = (item: BehaviorItem | undefined) => (item?.id ? { id: item.id, title: item.title ?? '' } : undefined);

  function ownerOf(source: BehaviorView['source'], decision: Json | undefined): BehaviorView['owner'] {
    if (decision) {
      const item = items.find(({ id }) => id === decision.item);
      return named(item && decision.criterion !== undefined ? criteriaOf(item).find(({ id }) => id === decision.criterion) : item);
    }
    if (source.type === 'request') return undefined;
    return named(items.flatMap(criteriaOf).find((criterion) => criterion.metadata?.scenario === source.id));
  }

  const raw = doc.plan.metadata?.expectedBehaviors;
  const entries: unknown[] = Array.isArray(raw) ? raw : [];
  const behaviors = entries.flatMap((entry, index): BehaviorView[] => {
    if (!isRecord(entry)) return [];
    const { id, expected, basis, foundBy } = entry;
    const source = sourceOf(entry.source);
    if (!source || !isText(id) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || !isText(expected) || !decisionIsValid(entry.decision)) return [];
    if (basis !== 'explicit' && basis !== 'inferred') return [];
    if (foundBy !== 'planner' && foundBy !== 'critic') return [];
    const decision = entry.decision as Json | undefined;
    const base = { index, id, expected, basis, source, foundBy } as const;
    if (decision?.type === 'excluded') {
      return isText(decision.reason) ? [{ ...base, state: 'excluded', reason: decision.reason }] : [{ ...base, state: 'open' }];
    }
    const owner = ownerOf(source, decision);
    if (!owner) return [{ ...base, state: 'open' }];
    return [{ ...base, state: 'covered', owner, ...(decision?.added ? { added: true as const } : {}) }];
  });
  return { behaviors, unreadable: entries.length - behaviors.length };
}
