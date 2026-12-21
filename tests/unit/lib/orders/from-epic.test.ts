/**
 * PAN-6398 WI-2: planBookFromEpic turns an epic's sub-tree into ordered book
 * items with reduced dependency prereqs and serialized conflict zones.
 */
import { describe, expect, it } from 'vitest';

import type { ClassifyLookups, PickupDoc } from '../../../../src/lib/backlog/pickup.js';
import type { SequenceEdge, SequenceNode, SequenceZone } from '../../../../src/lib/backlog/types.js';
import { planBookFromEpic, type EpicBookPlan, type EpicBookPlanInput } from '../../../../src/lib/orders/from-epic.js';

function node(issue: string, rank: number, over: Partial<SequenceNode> = {}): SequenceNode {
  return {
    issue,
    rank,
    size: 'M',
    importance: 'high',
    score: 50,
    condition: 'ok',
    dependsOn: [],
    zones: [],
    why: '',
    gate: 'auto',
    planning: 'auto',
    ...over,
  };
}
const unblocks = (from: string, to: string): SequenceEdge => ({
  from,
  to,
  type: 'unblocks',
  source: 'github-ref',
  confidence: 1,
});
const contains = (from: string, to: string): SequenceEdge => ({
  from,
  to,
  type: 'contains',
  source: 'github-ref',
  confidence: 1,
});

interface LookupFacts {
  labels?: Record<string, string[]>;
  closed?: string[];
}
function lookups(facts: LookupFacts = {}): ClassifyLookups {
  const closed = new Set(facts.closed ?? []);
  return {
    labels: (id) => facts.labels?.[id] ?? [],
    isPlanned: () => false,
    isInPipeline: () => false,
    isClosed: (id) => closed.has(id),
  };
}

function plan(
  doc: PickupDoc,
  over: Partial<EpicBookPlanInput> & { facts?: LookupFacts; books?: Record<string, string> } = {},
): EpicBookPlan {
  const books = over.books ?? {};
  return planBookFromEpic({
    epic: over.epic ?? 'PAN-6139',
    doc,
    lk: over.lk ?? lookups(over.facts),
    bookOf: over.bookOf ?? ((id) => books[id]),
    targetBookId: over.targetBookId ?? null,
  });
}

function ok(result: EpicBookPlan): Extract<EpicBookPlan, { ok: true }> {
  if (!result.ok) throw new Error(`expected a plan, got ${result.message}`);
  return result;
}

/** Items as [issue, ['PREREQ: reason', ...]] rows, for table comparisons. */
function table(result: EpicBookPlan): Array<[number, string, string[]]> {
  return ok(result).items.map((item) => [
    item.position,
    item.issue,
    item.prereqs.map(({ issue, reason }) => {
      if (!reason) return `${issue}: none`;
      return reason.kind === 'dependency' ? `${issue}: dependency` : `${issue}: zone ${reason.zone} (${reason.zoneTitle})`;
    }),
  ]);
}

const WORKED_CHILDREN: Array<[string, number]> = [
  ['PAN-6146', 285],
  ['PAN-6147', 286],
  ['PAN-6148', 287],
  ['PAN-6149', 288],
  ['PAN-6150', 290],
  ['PAN-6141', 292],
];
const WORKED_UNBLOCKS: Array<[string, string]> = [
  ['PAN-6146', 'PAN-6141'],
  ['PAN-6146', 'PAN-6147'],
  ['PAN-6146', 'PAN-6150'],
  ['PAN-6147', 'PAN-6148'],
  ['PAN-6147', 'PAN-6149'],
  ['PAN-6147', 'PAN-6150'],
  ['PAN-6148', 'PAN-6149'],
  ['PAN-6148', 'PAN-6150'],
  ['PAN-6149', 'PAN-6150'],
];

function workedDoc(): PickupDoc {
  return {
    zones: [],
    nodes: [node('PAN-6139', 280, { isEpic: true }), ...WORKED_CHILDREN.map(([id, rank]) => node(id, rank))],
    edges: [
      ...WORKED_CHILDREN.map(([id]) => contains('PAN-6139', id)),
      ...WORKED_UNBLOCKS.map(([from, to]) => unblocks(from, to)),
    ],
  };
}

describe('planBookFromEpic', () => {
  it('reproduces the worked example table exactly', () => {
    const result = plan(workedDoc());
    expect(table(result)).toEqual([
      [1, 'PAN-6146', []],
      [2, 'PAN-6147', ['PAN-6146: dependency']],
      [3, 'PAN-6148', ['PAN-6147: dependency']],
      [4, 'PAN-6149', ['PAN-6148: dependency']],
      [5, 'PAN-6150', ['PAN-6149: dependency']],
      [6, 'PAN-6141', ['PAN-6146: dependency']],
    ]);
    const done = ok(result);
    expect(done.hasChildren).toBe(true);
    expect(done.external).toEqual([]);
    expect(done.skipped).toEqual([]);
  });

  it('serializes a shared zone in the zone variant', () => {
    const doc = workedDoc();
    const zone: SequenceZone = { id: 'connect-worker', title: 'Connect Worker', paths: ['services/connect/**'], source: 'operator' };
    doc.zones.push(zone);
    for (const n of doc.nodes) {
      if (n.issue === 'PAN-6150' || n.issue === 'PAN-6141') n.zones = [{ zone: 'connect-worker', source: 'operator', confidence: 1 }];
    }
    expect(table(plan(doc))).toEqual([
      [1, 'PAN-6146', []],
      [2, 'PAN-6147', ['PAN-6146: dependency']],
      [3, 'PAN-6148', ['PAN-6147: dependency']],
      [4, 'PAN-6149', ['PAN-6148: dependency']],
      [5, 'PAN-6150', ['PAN-6149: dependency']],
      [6, 'PAN-6141', ['PAN-6146: dependency', 'PAN-6150: zone connect-worker (Connect Worker)']],
    ]);
  });

  it('skips a nested epic as nested-epic and makes its children items', () => {
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('PAN-1', 1, { isEpic: true }), node('PAN-2', 2, { isEpic: true }), node('PAN-3', 3), node('PAN-4', 4)],
      edges: [contains('PAN-1', 'PAN-2'), contains('PAN-2', 'PAN-3'), contains('PAN-1', 'PAN-4')],
    };
    const result = ok(plan(doc, { epic: 'PAN-1' }));
    expect(result.items.map((item) => item.issue)).toEqual(['PAN-3', 'PAN-4']);
    expect(result.skipped).toEqual([{ issue: 'PAN-2', reason: 'nested-epic', sentence: 'PAN-2 is an epic; its children are included.' }]);
  });

  it('skips a vetoed child and lists it as an in-epic external prereq of a dependent', () => {
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('PAN-1', 1, { isEpic: true }), node('PAN-2', 2), node('PAN-3', 3)],
      edges: [contains('PAN-1', 'PAN-2'), contains('PAN-1', 'PAN-3'), unblocks('PAN-2', 'PAN-3')],
    };
    const result = ok(plan(doc, { epic: 'PAN-1', facts: { labels: { 'PAN-2': ['vetoed'] } } }));
    expect(table(result)).toEqual([[1, 'PAN-3', ['PAN-2: dependency']]]);
    expect(result.skipped).toEqual([{ issue: 'PAN-2', reason: 'vetoed', sentence: 'PAN-2 is vetoed.' }]);
    expect(result.external).toEqual([{ issue: 'PAN-2', inEpic: true, neededBy: ['PAN-3'] }]);
  });

  it('skips a closed child and never uses it as a prereq', () => {
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('PAN-1', 1, { isEpic: true }), node('PAN-2', 2), node('PAN-3', 3)],
      edges: [contains('PAN-1', 'PAN-2'), contains('PAN-1', 'PAN-3'), unblocks('PAN-2', 'PAN-3')],
    };
    const result = ok(plan(doc, { epic: 'PAN-1', facts: { closed: ['PAN-2'] } }));
    expect(table(result)).toEqual([[1, 'PAN-3', []]]);
    expect(result.skipped).toEqual([{ issue: 'PAN-2', reason: 'closed', sentence: 'PAN-2 is closed.' }]);
    expect(result.external).toEqual([]);
  });

  it('skips a child in another book with its bookId and lists it as an external prereq', () => {
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('PAN-1', 1, { isEpic: true }), node('PAN-2', 2), node('PAN-3', 3)],
      edges: [contains('PAN-1', 'PAN-2'), contains('PAN-1', 'PAN-3'), unblocks('PAN-2', 'PAN-3')],
    };
    const result = ok(plan(doc, { epic: 'PAN-1', books: { 'PAN-2': 'other' } }));
    expect(table(result)).toEqual([[1, 'PAN-3', ['PAN-2: dependency']]]);
    expect(result.skipped).toEqual([
      { issue: 'PAN-2', reason: 'other-book', bookId: 'other', sentence: 'PAN-2 belongs to order book other.' },
    ]);
    expect(result.external).toEqual([{ issue: 'PAN-2', inEpic: true, neededBy: ['PAN-3'] }]);
  });

  it('skips a child already in the target book, keeps it for zone serialization, and does not list it as external', () => {
    const doc: PickupDoc = {
      zones: [{ id: 'z1', title: 'Zone One', paths: ['a/**'], source: 'operator' }],
      nodes: [
        node('PAN-1', 1, { isEpic: true }),
        node('PAN-2', 2, { zones: [{ zone: 'z1', source: 'operator', confidence: 1 }] }),
        node('PAN-3', 3, { zones: [{ zone: 'z1', source: 'operator', confidence: 1 }] }),
      ],
      edges: [contains('PAN-1', 'PAN-2'), contains('PAN-1', 'PAN-3')],
    };
    const result = ok(plan(doc, { epic: 'PAN-1', targetBookId: 'book', books: { 'PAN-2': 'book' } }));
    expect(table(result)).toEqual([[1, 'PAN-3', ['PAN-2: zone z1 (Zone One)']]]);
    expect(result.skipped).toEqual([
      { issue: 'PAN-2', reason: 'in-target-book', sentence: 'PAN-2 is already in this book and is left unchanged.' },
    ]);
    expect(result.external).toEqual([]);
  });

  it('keeps a blocker outside the epic as a prereq and lists it with inEpic false', () => {
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('PAN-1', 1, { isEpic: true }), node('PAN-2', 2), node('PAN-9', 9)],
      edges: [contains('PAN-1', 'PAN-2'), unblocks('PAN-9', 'PAN-2')],
    };
    const result = ok(plan(doc, { epic: 'PAN-1' }));
    expect(table(result)).toEqual([[1, 'PAN-2', ['PAN-9: dependency']]]);
    expect(result.external).toEqual([{ issue: 'PAN-9', inEpic: false, neededBy: ['PAN-2'] }]);
  });

  it('makes a nested epic with an edge into a member that member’s prereq and an in-epic external', () => {
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('PAN-1', 1, { isEpic: true }), node('PAN-2', 2, { isEpic: true }), node('PAN-3', 3), node('PAN-4', 4)],
      edges: [contains('PAN-1', 'PAN-2'), contains('PAN-2', 'PAN-3'), contains('PAN-1', 'PAN-4'), unblocks('PAN-2', 'PAN-4')],
    };
    const result = ok(plan(doc, { epic: 'PAN-1' }));
    expect(result.skipped.map((entry) => [entry.issue, entry.reason])).toEqual([['PAN-2', 'nested-epic']]);
    expect(result.items.find((item) => item.issue === 'PAN-4')?.prereqs).toEqual([{ issue: 'PAN-2', reason: { kind: 'dependency' } }]);
    expect(result.external).toEqual([{ issue: 'PAN-2', inEpic: true, neededBy: ['PAN-4'] }]);
  });

  it('places M1 before M2 when M1 blocks M2 through an issue outside the epic', () => {
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('PAN-1', 1, { isEpic: true }), node('PAN-11', 20), node('PAN-12', 10), node('PAN-99', 30)],
      edges: [contains('PAN-1', 'PAN-11'), contains('PAN-1', 'PAN-12'), unblocks('PAN-11', 'PAN-99'), unblocks('PAN-99', 'PAN-12')],
    };
    const result = plan(doc, { epic: 'PAN-1' });
    expect(table(result)).toEqual([
      [1, 'PAN-11', []],
      [2, 'PAN-12', ['PAN-99: dependency']],
    ]);
    expect(ok(result).external).toEqual([{ issue: 'PAN-99', inEpic: false, neededBy: ['PAN-12'] }]);
  });

  it('refuses a cycle through an epic edge', () => {
    // PAN-3 blocks PAN-2; PAN-2 blocks the epic, which contains PAN-3: a cycle PAN-2 -> PAN-3 -> PAN-2.
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('PAN-1', 1, { isEpic: true }), node('PAN-2', 2), node('PAN-3', 3)],
      edges: [contains('PAN-1', 'PAN-2'), contains('PAN-1', 'PAN-3'), unblocks('PAN-3', 'PAN-2'), unblocks('PAN-2', 'PAN-1')],
    };
    const result = plan(doc, { epic: 'PAN-1' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('cycle');
    expect(result.cycle[0]).toBe(result.cycle[result.cycle.length - 1]);
    expect(result.cycle).toEqual(['PAN-2', 'PAN-3', 'PAN-2']);
    expect(result.message).toBe('dependency cycle: PAN-2 \u2192 PAN-3 \u2192 PAN-2');
  });

  it('matches lower-case sequence ids against an upper-case epic', () => {
    const doc: PickupDoc = {
      zones: [],
      nodes: [node('pan-1', 1, { isEpic: true }), node('pan-2', 2), node('pan-3', 3)],
      edges: [contains('pan-1', 'pan-2'), contains('pan-1', 'pan-3'), unblocks('pan-2', 'pan-3')],
    };
    const result = ok(plan(doc, { epic: 'PAN-1' }));
    expect(result.hasChildren).toBe(true);
    expect(table(result)).toEqual([
      [1, 'PAN-2', []],
      [2, 'PAN-3', ['PAN-2: dependency']],
    ]);
  });

  it('reports hasChildren false for an issue with no contains edges', () => {
    const doc: PickupDoc = { zones: [], nodes: [node('PAN-1', 1)], edges: [] };
    const result = ok(plan(doc, { epic: 'PAN-1' }));
    expect(result.hasChildren).toBe(false);
    expect(result.items).toEqual([]);
  });
});
