/**
 * PAN-6398 FR-1 to FR-3: plan an order book from an epic's sub-tree.
 *
 * Pure: every fact (the sequence, the pickup lookups, which book holds each
 * issue) is injected, and nothing is read or written. The caller (the
 * `POST /api/orders/from-epic` route) writes the plan with one `createBook`
 * and one `addItems`.
 *
 * Steps (PRD `.pan/drafts/pan-6398.md`, "The algorithm"):
 * 1. bucket every member of the epic, at any depth, into kept (K) or skipped;
 * 2. refuse a cycle in the hard-blocker graph reachable from K;
 * 3. order K by `pickupOrder` (the one pickup ordering, parent NFR-3);
 * 4. drop every hard blocker another hard blocker already reaches;
 * 5. serialize shared conflict zones along that order;
 * 6. split K into written (W) and skipped by book membership;
 * 7-9. build items with reasons, external prerequisites and skip sentences.
 */
import {
  classifyIssue,
  effectiveZones,
  pickupOrder,
  unsatisfiedBlockers,
  type ClassifyLookups,
  type PickupDoc,
} from '../backlog/pickup.js';
import { epicMembers } from '../backlog/sequence-canonical.js';
import { compareIssueIds, type SequenceNode } from '../backlog/types.js';
import { buildPrereqReasoner, type PrereqReason } from './prereq-reason.js';

export interface EpicBookPlanInput {
  /** Upper-case issue id. */
  epic: string;
  doc: PickupDoc;
  lk: ClassifyLookups;
  /** Upper-case issue id -> the id of the non-complete book that holds it (resolver.membership). */
  bookOf: (issue: string) => string | undefined;
  /** The target book's id, or null for a new book. */
  targetBookId: string | null;
}

export type EpicSkipReason = 'not-in-sequence' | 'nested-epic' | 'closed' | 'vetoed' | 'other-book' | 'in-target-book';
export interface EpicBookItem {
  issue: string;
  position: number;
  prereqs: Array<{ issue: string; reason: PrereqReason | null }>;
}
export interface EpicSkipped {
  issue: string;
  reason: EpicSkipReason;
  bookId?: string;
  sentence: string;
}
export interface EpicExternalPrereq {
  issue: string;
  inEpic: boolean;
  neededBy: string[];
}
export type EpicBookPlan =
  | { ok: true; epic: string; hasChildren: boolean; items: EpicBookItem[]; external: EpicExternalPrereq[]; skipped: EpicSkipped[] }
  | { ok: false; kind: 'cycle'; cycle: string[]; message: string };

/** One plain sentence per skip reason, shown in the preview. */
export function describeEpicSkip(skipped: Omit<EpicSkipped, 'sentence'>): string {
  const id = skipped.issue;
  switch (skipped.reason) {
    case 'not-in-sequence':
      return `${id} is not in the backlog sequence.`;
    case 'nested-epic':
      return `${id} is an epic; its children are included.`;
    case 'closed':
      return `${id} is closed.`;
    case 'vetoed':
      return `${id} is vetoed.`;
    case 'other-book':
      return `${id} belongs to order book ${skipped.bookId ?? 'unknown'}.`;
    case 'in-target-book':
      return `${id} is already in this book and is left unchanged.`;
  }
}

/** Rotate a closed loop [A, B, ..., A] to start and end at its lowest id. */
function rotateLoop(loop: readonly string[]): string[] {
  const open = loop.slice(0, -1);
  let min = 0;
  for (let i = 1; i < open.length; i++) if (compareIssueIds(open[i]!, open[min]!) < 0) min = i;
  const rotated = [...open.slice(min), ...open.slice(0, min)];
  return [...rotated, rotated[0]!];
}

/** The sequence with every node and edge id upper-cased, so every join below compares the same spelling. */
function upperCaseDoc(doc: PickupDoc): PickupDoc {
  return {
    ...doc,
    nodes: doc.nodes.map((node) => ({ ...node, issue: node.issue.toUpperCase() })),
    edges: doc.edges.map((edge) => ({ ...edge, from: edge.from.toUpperCase(), to: edge.to.toUpperCase() })),
  };
}

export function planBookFromEpic(input: EpicBookPlanInput): EpicBookPlan {
  const { lk, bookOf, targetBookId } = input;
  const epic = input.epic.toUpperCase();
  const doc = upperCaseDoc(input.doc);
  const nodes = new Map<string, SequenceNode>(doc.nodes.map((node) => [node.issue, node]));

  // Step 1: members, bucketed.
  const members = new Set(epicMembers(doc.edges).get(epic) ?? []);
  members.delete(epic);
  const hasChildren = members.size > 0;
  const kept = new Set<string>();
  const skipped: Array<Omit<EpicSkipped, 'sentence'>> = [];
  for (const id of [...members].sort(compareIssueIds)) {
    const node = nodes.get(id.toUpperCase());
    if (!node) {
      skipped.push({ issue: id, reason: 'not-in-sequence' });
      continue;
    }
    const state = classifyIssue(node, lk);
    if (state.epic) skipped.push({ issue: id, reason: 'nested-epic' });
    else if (lk.isClosed?.(id) === true) skipped.push({ issue: id, reason: 'closed' });
    else if (state.vetoed) skipped.push({ issue: id, reason: 'vetoed' });
    else kept.add(id);
  }

  // Memoized hard() and reach(), local to this call.
  const hardMemo = new Map<string, string[]>();
  const hard = (id: string): string[] => {
    let found = hardMemo.get(id);
    if (!found) hardMemo.set(id, (found = unsatisfiedBlockers(id, doc, lk).blockers));
    return found;
  };
  const reachMemo = new Map<string, Set<string>>();
  const reach = (id: string): Set<string> => {
    let found = reachMemo.get(id);
    if (found) return found;
    found = new Set<string>();
    const stack = [...hard(id)];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (found.has(next)) continue;
      found.add(next);
      stack.push(...hard(next));
    }
    reachMemo.set(id, found);
    return found;
  };

  // Step 2: cycle check over hard() from every kept member.
  const visitState = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    visitState.set(id, 'visiting');
    path.push(id);
    for (const blocker of hard(id)) {
      const seen = visitState.get(blocker);
      if (seen === 'visiting') {
        // `path` runs dependent -> blocker; report blocker -> dependent, like write-sequence.
        const loop = [...path.slice(path.indexOf(blocker)), blocker].reverse();
        return rotateLoop(loop);
      }
      if (seen !== 'done') {
        const found = visit(blocker);
        if (found) return found;
      }
    }
    path.pop();
    visitState.set(id, 'done');
    return null;
  };
  for (const id of [...kept].sort(compareIssueIds)) {
    if (visitState.get(id) === 'done') continue;
    const cycle = visit(id);
    if (cycle) return { ok: false, kind: 'cycle', cycle, message: `dependency cycle: ${cycle.join(' \u2192 ')}` };
  }

  // Step 3: order.
  const order = pickupOrder(doc, lk).filter((id) => kept.has(id));

  // Step 4: reduce hard blockers to the ones no other hard blocker reaches.
  const deps = (m: string): string[] => {
    const all = hard(m);
    return all.filter((p) => !all.some((q) => q !== p && reach(q).has(p))).sort(compareIssueIds);
  };

  // Step 5: serialize shared zones along the order. No second reduction (D-3).
  const zoneIds = (id: string): string[] => {
    const node = nodes.get(id.toUpperCase());
    return node ? effectiveZones(node, doc, lk).map((entry) => entry.zone) : [];
  };
  const prereqs = new Map<string, string[]>();
  // Everything m already waits for: through the prereqs of walked members, and
  // through hard() for an issue outside K (or not walked yet).
  const bookReach = (own: readonly string[]): Set<string> => {
    const seen = new Set<string>();
    const stack = [...own];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...(prereqs.get(next) ?? hard(next)));
    }
    return seen;
  };
  const last = new Map<string, string>();
  for (const m of order) {
    const own = deps(m);
    for (const zone of zoneIds(m)) {
      const holder = last.get(zone);
      if (holder !== undefined && !bookReach(own).has(holder)) own.push(holder);
      last.set(zone, m);
    }
    prereqs.set(m, own);
  }

  // Step 6: split K into written (W) and skipped by book membership.
  const written: string[] = [];
  for (const m of order) {
    const book = bookOf(m);
    if (targetBookId !== null && book === targetBookId) skipped.push({ issue: m, reason: 'in-target-book' });
    else if (book !== undefined) skipped.push({ issue: m, reason: 'other-book', bookId: book });
    else written.push(m);
  }
  const writtenSet = new Set(written);

  // Step 7: items with reasons.
  const reasoner = buildPrereqReasoner({ edges: doc.edges, zones: doc.zones, effectiveZones: zoneIds });
  const items: EpicBookItem[] = written.map((m, index) => ({
    issue: m,
    position: index + 1,
    prereqs: (prereqs.get(m) ?? []).map((p) => ({ issue: p, reason: reasoner(p, m) })),
  }));

  // Step 8: external prerequisites.
  const neededBy = new Map<string, Set<string>>();
  for (const item of items) {
    for (const { issue: p } of item.prereqs) {
      if (writtenSet.has(p)) continue;
      if (targetBookId !== null && bookOf(p) === targetBookId) continue;
      let set = neededBy.get(p);
      if (!set) neededBy.set(p, (set = new Set()));
      set.add(item.issue);
    }
  }
  const external: EpicExternalPrereq[] = [...neededBy.keys()].sort(compareIssueIds).map((p) => ({
    issue: p,
    inEpic: members.has(p),
    neededBy: [...neededBy.get(p)!].sort(compareIssueIds),
  }));

  // Step 9: skip sentences, sorted by issue.
  const skippedOut = skipped
    .sort((a, b) => compareIssueIds(a.issue, b.issue))
    .map((entry) => ({ ...entry, sentence: describeEpicSkip(entry) }));

  return { ok: true, epic, hasChildren, items, external, skipped: skippedOut };
}
