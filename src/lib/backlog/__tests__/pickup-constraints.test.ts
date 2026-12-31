/**
 * PAN-6395: pickup respects hard dependencies and conflict zones.
 * Fixtures are built here; lookups come from plain maps.
 */
import { describe, expect, it } from 'vitest';

import {
  computeCohort,
  computeLanes,
  computeWaves,
  describeWaitReason,
  effectiveZones,
  explainPickup,
  nodePickupDetails,
  pickupConstraint,
  selectStartable,
  pickupOrder,
  suggestedZones,
  unsatisfiedBlockers,
  zoneHolders,
  type ClassifyLookups,
  type PickupDoc,
} from '../pickup.js';
import type { BlockerLanding } from '../../orders/blocker-landing.js';
import type { SequenceEdge, SequenceNode, SequenceZone, ZoneMembership } from '../types.js';

function node(issue: string, rank: number, extra: Partial<SequenceNode> = {}): SequenceNode {
  return {
    issue, rank, size: 'M', importance: 'medium', score: 50, condition: 'ok', dependsOn: [], zones: [],
    why: '', gate: 'auto', planning: 'auto', ...extra,
  };
}

function edge(from: string, to: string, extra: Partial<SequenceEdge> = {}): SequenceEdge {
  return { from, to, type: 'unblocks', source: 'operator', confidence: 1, ...extra };
}

function contains(epic: string, child: string): SequenceEdge {
  return { from: epic, to: child, type: 'contains', source: 'operator', confidence: 1 };
}

function zone(id: string, paths: string[]): SequenceZone {
  return { id, title: `Zone ${id}`, paths, source: 'operator' };
}

function ai(zoneId: string, confidence: number): ZoneMembership {
  return { zone: zoneId, source: 'ai-inferred', confidence };
}

interface Facts {
  labels?: Record<string, string[]>;
  planned?: string[];
  workspace?: string[];
  started?: string[];
  closed?: string[];
  landed?: string[];
  landings?: Record<string, BlockerLanding>;
  scope?: Record<string, { paths: string[]; complete: boolean }>;
}

function lookups(facts: Facts = {}): ClassifyLookups {
  const has = (list: string[] | undefined, id: string) => (list ?? []).includes(id);
  return {
    labels: (id) => facts.labels?.[id] ?? ['ready', 'released'],
    isPlanned: (id) => facts.planned ? has(facts.planned, id) : true,
    isInPipeline: (id) => has(facts.workspace, id) || has(facts.started, id),
    isWorkStarted: (id) => has(facts.started, id),
    isClosed: (id) => has(facts.closed, id),
    hasLanded: (id) => has(facts.closed, id) || has(facts.landed, id),
    landingOf: (id) => facts.landings?.[id] ?? null,
    planFilesScope: (id) => facts.scope?.[id] ?? null,
  };
}

function doc(nodes: SequenceNode[], edges: SequenceEdge[] = [], zones: SequenceZone[] = []): PickupDoc {
  return { nodes, edges, zones };
}

describe('unsatisfiedBlockers (M-1, M-2)', () => {
  it('treats an absent or closed blocker as satisfied and an open one as not', () => {
    const d = doc([node('A', 1), node('B', 2), node('C', 3)], [edge('A', 'C'), edge('B', 'C'), edge('GONE', 'C')]);
    expect(unsatisfiedBlockers('C', d, lookups({ closed: ['B'] }))).toEqual({ blockers: ['A'], stalled: [] });
  });

  it('reports a parked blocker and a vetoed blocker as unsatisfied and stalled', () => {
    const d = doc([node('A', 1), node('B', 2, { gate: 'blocked' }), node('C', 3)], [edge('A', 'C'), edge('B', 'C')]);
    const lk = lookups({ labels: { A: ['parked'], C: ['ready', 'released'] } });
    expect(unsatisfiedBlockers('C', d, lk)).toEqual({
      blockers: ['A', 'B'],
      stalled: [{ issue: 'A', state: 'parked' }, { issue: 'B', state: 'vetoed' }],
    });
  });

  it('blocks each member of an epic at depth 1 and depth 2', () => {
    const d = doc(
      [node('X', 1), node('E', 2, { isEpic: true }), node('S', 3, { isEpic: true }), node('C1', 4), node('C2', 5)],
      [edge('X', 'E'), contains('E', 'C1'), contains('E', 'S'), contains('S', 'C2')],
    );
    expect(unsatisfiedBlockers('C1', d, lookups()).blockers).toEqual(['X']);
    expect(unsatisfiedBlockers('C2', d, lookups()).blockers).toEqual(['X']);
  });

  it('ignores a low-confidence inferred edge and a dismissed operator edge', () => {
    const d = doc([node('A', 1), node('B', 2), node('C', 3)], [
      edge('A', 'C', { source: 'ai-inferred', confidence: 0.5 }),
      edge('B', 'C', { dismissed: true }),
    ]);
    expect(unsatisfiedBlockers('C', d, lookups()).blockers).toEqual([]);
  });
});

describe('effectiveZones and suggestedZones (M-3, M-4)', () => {
  const zones = [zone('backlog', ['src/lib/backlog/**']), zone('docs', ['docs/**']), zone('cli', ['src/cli/**'])];

  it('lets a complete plan scope replace an inferred zone', () => {
    const n = node('A', 1, { zones: [ai('docs', 0.9)] });
    const lk = lookups({ scope: { A: { paths: ['src/lib/backlog/pickup.ts'], complete: true } } });
    expect(effectiveZones(n, doc([n], [], zones), lk)).toEqual([{ zone: 'backlog', source: 'plan' }]);
  });

  it('adds a strong inferred zone to a partial plan scope', () => {
    const n = node('A', 1, { zones: [ai('docs', 0.9)] });
    const lk = lookups({ scope: { A: { paths: ['src/lib/backlog/pickup.ts'], complete: false } } });
    expect(effectiveZones(n, doc([n], [], zones), lk)).toEqual([
      { zone: 'backlog', source: 'plan' },
      { zone: 'docs', source: 'ai-inferred' },
    ]);
  });

  it('uses only inferred zones at or above 0.7 without a plan', () => {
    const n = node('A', 1, { zones: [ai('docs', 0.9), ai('cli', 0.5)] });
    expect(effectiveZones(n, doc([n], [], zones), lookups())).toEqual([{ zone: 'docs', source: 'ai-inferred' }]);
  });

  it('removes a plan zone the operator excluded and adds an operator zone', () => {
    const n = node('A', 1, { zones: [
      { zone: 'backlog', source: 'operator', confidence: 1, excluded: true },
      { zone: 'cli', source: 'operator', confidence: 1 },
    ] });
    const lk = lookups({ scope: { A: { paths: ['src/lib/backlog/pickup.ts'], complete: true } } });
    expect(effectiveZones(n, doc([n], [], zones), lk)).toEqual([{ zone: 'cli', source: 'operator' }]);
  });

  it('gives an epic no zones', () => {
    const n = node('E', 1, { isEpic: true, zones: [{ zone: 'cli', source: 'operator', confidence: 1 }] });
    expect(effectiveZones(n, doc([n], [], zones), lookups())).toEqual([]);
  });

  it('suggests a weak inferred zone and omits an effective one', () => {
    const n = node('A', 1, { zones: [ai('docs', 0.5), ai('cli', 0.9), ai('nope', 0.3)] });
    expect(suggestedZones(n, doc([n], [], zones), lookups())).toEqual([{ zone: 'docs', confidence: 0.5 }]);
  });
});

describe('zoneHolders (M-5)', () => {
  const zones = [zone('z', ['src/z/**'])];
  const a = node('A', 1, { zones: [{ zone: 'z', source: 'operator', confidence: 1 }] });
  const d = doc([a], [], zones);

  it('names a work-started node and drops it once it has landed', () => {
    expect(zoneHolders(d, lookups({ started: ['A'] })).get('z')).toBe('A');
    expect(zoneHolders(d, lookups({ started: ['A'], landed: ['A'] })).has('z')).toBe(false);
  });

  it('ignores a workspace that is not a node and a planning-only workspace', () => {
    expect(zoneHolders(d, lookups({ started: ['OTHER'] })).size).toBe(0);
    expect(zoneHolders(d, lookups({ workspace: ['A'] })).size).toBe(0);
  });
});

describe('pickupOrder (M-6)', () => {
  it('puts a blocker ahead of an unrelated issue through priority inheritance', () => {
    const d = doc([node('A', 1), node('C', 2), node('B', 50)], [edge('B', 'A')]);
    expect(pickupOrder(d, lookups())).toEqual(['B', 'A', 'C']);
  });

  it('passes no key from a parked dependent', () => {
    const d = doc([node('A', 1), node('C', 2), node('B', 50)], [edge('B', 'A')]);
    expect(pickupOrder(d, lookups({ labels: { A: ['parked'] } }))).toEqual(['C', 'B', 'A']);
  });

  it('terminates on a cycle through an epic and returns each node once', () => {
    const d = doc(
      [node('X', 1), node('E', 2, { isEpic: true }), node('C', 3)],
      [edge('X', 'E'), contains('E', 'C'), edge('C', 'X')],
    );
    const order = pickupOrder(d, lookups());
    expect([...order].sort()).toEqual(['C', 'E', 'X']);
    expect(order).toHaveLength(3);
  });
});

describe('selectStartable, explainPickup and pickupConstraint (M-7, D-4, D-14)', () => {
  const zones = [zone('z', ['src/z/**'])];
  const inZ = { zones: [{ zone: 'z', source: 'operator' as const, confidence: 1 }] };

  it('starts a blocker and holds its dependent waiting', () => {
    const d = doc([node('B', 1), node('A', 2)], [edge('A', 'B')]);
    const selection = selectStartable({ doc: d, lk: lookups(), slots: 5 });
    expect(selection.start.map((entry) => entry.issue)).toEqual(['A']);
    expect(selection.waiting).toEqual([{ issue: 'B', reason: { kind: 'blocked-by', blockers: ['A'] } }]);
  });

  it('starts one of two zone-mates and names it as the holder of the other', () => {
    const d = doc([node('X', 1, inZ), node('Y', 2, inZ)], [], zones);
    const selection = selectStartable({ doc: d, lk: lookups(), slots: 5 });
    expect(selection.start.map((entry) => entry.issue)).toEqual(['X']);
    expect(selection.waiting).toEqual([{ issue: 'Y', reason: { kind: 'zone-busy', zone: 'z', zoneTitle: 'Zone z', holder: 'X' } }]);
  });

  it('holds a zone while its work-started holder has not landed', () => {
    const d = doc([node('H', 1, inZ), node('Y', 2, inZ)], [], zones);
    const busy = selectStartable({ doc: d, lk: lookups({ started: ['H'] }), slots: 5 });
    expect(busy.waiting).toEqual([{ issue: 'Y', reason: { kind: 'zone-busy', zone: 'z', zoneTitle: 'Zone z', holder: 'H' } }]);
    const landed = selectStartable({ doc: d, lk: lookups({ started: ['H'], landed: ['H'] }), slots: 5 });
    expect(landed.start.map((entry) => entry.issue)).toEqual(['Y']);
  });

  it('makes the second free issue wait for a slot', () => {
    const d = doc([node('A', 1), node('B', 2)]);
    const selection = selectStartable({ doc: d, lk: lookups(), slots: 1 });
    expect(selection.start.map((entry) => entry.issue)).toEqual(['A']);
    expect(selection.waiting).toEqual([{ issue: 'B', reason: { kind: 'no-slot' } }]);
  });

  it('leaves a refused book item out of both lists and starts an allowed one that is not ready', () => {
    const d = doc([node('A', 1)]);
    const lk = lookups({ labels: { A: ['ready', 'released'], BK1: [], BK2: [] } });
    const input = {
      doc: d, lk, slots: 5,
      book: { items: ['BK1', 'BK2'], allows: (issue: string) => issue === 'BK2' },
    };
    const selection = selectStartable(input);
    expect(selection.start).toEqual([
      expect.objectContaining({ issue: 'BK2', source: 'book', rank: null, size: null }),
      expect.objectContaining({ issue: 'A', source: 'backlog', rank: 1, size: 'M' }),
    ]);
    expect(selection.waiting).toEqual([]);
    expect(explainPickup('BK1', input, selection)).toEqual({ kind: 'book-held' });
  });

  it('passes issues already started this round to allows', () => {
    const seen: string[][] = [];
    selectStartable({
      doc: doc([]), lk: lookups(), slots: 5,
      book: { items: ['P', 'Q'], allows: (_issue, started) => { seen.push([...started]); return true; } },
    });
    expect(seen).toEqual([[], ['P']]);
  });

  it('explains each verdict kind', () => {
    const d = doc([
      node('F', 1), node('V', 2, { gate: 'blocked' }), node('P', 3), node('O', 4), node('E', 5, { isEpic: true }),
      node('S', 6), node('W', 7), node('NR', 8), node('NP', 9), node('NL', 10),
    ], [edge('S', 'W')]);
    const lk = lookups({
      started: ['F'],
      planned: ['F', 'V', 'P', 'O', 'E', 'S', 'W', 'NR', 'NL'],
      labels: { P: ['ready', 'released', 'parked'], O: ['ready', 'objection'], NR: [], NP: ['ready'], NL: ['ready'] },
    });
    const input = { doc: d, lk, slots: 5 };
    const selection = selectStartable(input);
    const kinds = Object.fromEntries(['F', 'V', 'P', 'O', 'E', 'S', 'NR', 'NP', 'NL'].map((id) => [id, explainPickup(id, input, selection).kind]));
    expect(kinds).toEqual({
      F: 'in-flight', V: 'vetoed', P: 'parked', O: 'objection', E: 'epic', S: 'startable',
      NR: 'not-ready', NP: 'needs-plan', NL: 'needs-release',
    });
    expect(explainPickup('W', input, selection)).toEqual({ kind: 'waiting', reason: { kind: 'blocked-by', blockers: ['S'] } });
  });

  it('never lets an issue block itself through its own workspace', () => {
    const d = doc([node('A', 1, inZ), node('B', 2, inZ)], [], zones);
    expect(pickupConstraint('A', { doc: d, lk: lookups({ started: ['A'] }) })).toBeNull();
    expect(pickupConstraint('B', { doc: d, lk: lookups({ started: ['A'] }) })).toEqual({ kind: 'zone-busy', zone: 'z', zoneTitle: 'Zone z', holder: 'A' });
    expect(pickupConstraint('NOT-A-NODE', { doc: d, lk: lookups() })).toBeNull();
  });

  it('lets every book item start and gives no constraint when the document has no nodes', () => {
    const input = { doc: doc([]), lk: lookups(), slots: 5, book: { items: ['P', 'Q'], allows: () => true } };
    expect(selectStartable(input).start.map((entry) => entry.issue)).toEqual(['P', 'Q']);
    expect(pickupConstraint('P', input)).toBeNull();
  });

  it('starts a planned, released issue whose workspace is planning-only', () => {
    const d = doc([node('A', 1)]);
    const input = { doc: d, lk: lookups({ workspace: ['A'] }), slots: 5 };
    const selection = selectStartable(input);
    expect(selection.start.map((entry) => entry.issue)).toEqual(['A']);
    expect(explainPickup('A', input, selection).kind).toBe('startable');
  });

  it('does not deadlock when the dependent of a zone-mate was planned first', () => {
    const d = doc([node('B', 1, inZ), node('A', 2, inZ)], [edge('A', 'B')], zones);
    const input = { doc: d, lk: lookups({ workspace: ['B'] }), slots: 5 };
    const selection = selectStartable(input);
    expect(selection.start.map((entry) => entry.issue)).toEqual(['A']);
    expect(selection.waiting).toEqual([{ issue: 'B', reason: { kind: 'blocked-by', blockers: ['A'] } }]);
    expect(explainPickup('B', input, selection).kind).not.toBe('in-flight');
  });
});

describe('describeWaitReason (D-5)', () => {
  it('words each reason exactly', () => {
    expect(describeWaitReason({ kind: 'blocked-by', blockers: ['PAN-A'] })).toBe('Not startable yet: PAN-A must land first.');
    expect(describeWaitReason({ kind: 'blocked-by', blockers: ['PAN-A', 'PAN-B'] })).toBe('Not startable yet: PAN-A and PAN-B must land first.');
    expect(describeWaitReason({ kind: 'blocked-by', blockers: ['PAN-A', 'PAN-B', 'PAN-C'] })).toBe('Not startable yet: PAN-A, PAN-B and PAN-C must land first.');
    expect(describeWaitReason({ kind: 'blocked-by', blockers: ['PAN-A'], stalled: [{ issue: 'PAN-A', state: 'parked' }] }))
      .toBe('Not startable yet: PAN-A must land first, and PAN-A is parked.');
    expect(describeWaitReason({ kind: 'zone-busy', zone: 'backlog', zoneTitle: 'Backlog pickup', holder: 'PAN-H' }))
      .toBe('Not startable yet: PAN-H is working in Backlog pickup. It starts when PAN-H lands.');
    expect(describeWaitReason({ kind: 'no-slot' })).toBe('Not startable yet: every agent slot is in use.');
  });
});

describe('forecast follows pickup order and the constraints (FR-13)', () => {
  const zones = [zone('z', ['src/z/**'])];
  const inZ = { zones: [{ zone: 'z', source: 'operator' as const, confidence: 1 }] };

  it('never puts an issue in the same wave as its unsatisfied blocker', () => {
    const d = doc([node('B', 1), node('A', 2)], [edge('A', 'B')]);
    const waves = computeWaves(d, lookups(), 5).map((wave) => wave.map((item) => item.issue));
    expect(waves).toEqual([['A'], ['B']]);
  });

  it('puts two zone-mates in different waves and marks the later one zone-busy', () => {
    const d = doc([node('X', 1, inZ), node('Y', 2, inZ)], [], zones);
    const waves = computeWaves(d, lookups(), 5);
    expect(waves.map((wave) => wave.map((item) => item.issue))).toEqual([['X'], ['Y']]);
    expect(waves[1]![0]!.waitReason).toEqual({ kind: 'zone-busy', zone: 'z', zoneTitle: 'Zone z', holder: 'X' });
  });

  it('starts a lane block at or after its blocker ends, with a blocked-by reason', () => {
    const d = doc([node('B', 1), node('A', 2)], [edge('A', 'B')]);
    const { blocks } = computeLanes(d, lookups(), 3);
    const a = blocks.find((block) => block.issue === 'A')!;
    const b = blocks.find((block) => block.issue === 'B')!;
    expect(b.start).toBeGreaterThanOrEqual(a.end);
    expect(b.waitReason).toEqual({ kind: 'blocked-by', blockers: ['A'] });
  });

  it('starts a zone-mate lane block after the first one ends', () => {
    const d = doc([node('X', 1, inZ), node('Y', 2, inZ)], [], zones);
    const { blocks } = computeLanes(d, lookups(), 3);
    const x = blocks.find((block) => block.issue === 'X')!;
    const y = blocks.find((block) => block.issue === 'Y')!;
    expect(y.start).toBeGreaterThanOrEqual(x.end);
    expect(y.waitReason).toEqual({ kind: 'zone-busy', zone: 'z', zoneTitle: 'Zone z', holder: 'X' });
  });
});

describe('review fixes (PAN-6395)', () => {
  const zones = [zone('z', ['src/z/**'])];
  const inZ = { zones: [{ zone: 'z', source: 'operator' as const, confidence: 1 }] };

  it('places an issue held back only by in-flight work in the first non-empty wave and the cohort', () => {
    const d = doc([node('H', 1, inZ), node('Y', 2, inZ)], [], zones);
    const lk = lookups({ started: ['H'] });
    const waves = computeWaves(d, lk, 5);
    expect(waves.map((wave) => wave.map((item) => item.issue))).toEqual([['Y']]);
    expect(waves[0]![0]!.waitReason).toEqual({ kind: 'zone-busy', zone: 'z', zoneTitle: 'Zone z', holder: 'H' });
    expect(computeCohort(d, lk, 1)).toEqual(['H', 'Y']);
  });

  it('gives an issue whose work already started no constraint, even with an open blocker', () => {
    const d = doc([node('A', 1), node('B', 2)], [edge('A', 'B')]);
    expect(pickupConstraint('B', { doc: d, lk: lookups({ started: ['B'] }) })).toBeNull();
    expect(pickupConstraint('B', { doc: d, lk: lookups() })).toEqual({ kind: 'blocked-by', blockers: ['A'] });
  });

  it('reports the same details per node as the one-issue helpers', () => {
    const d = doc([node('X', 1, inZ), node('Y', 2, { zones: [ai('z', 0.5)] }), node('W', 3)], [edge('X', 'W')], zones);
    const input = { doc: d, lk: lookups(), slots: 5 };
    const selection = selectStartable(input);
    const details = nodePickupDetails(input, selection);
    for (const n of d.nodes) {
      expect(details.get(n.issue)).toMatchObject({
        effectiveZones: effectiveZones(n, d, input.lk),
        suggestedZones: suggestedZones(n, d, input.lk),
        verdict: explainPickup(n.issue, input, selection),
      });
    }
  });
});

describe('nodePickupDetails: the line and what waits (PAN-6396)', () => {
  const zones = [zone('map', ['map/**']), zone('nav', ['nav/**'])];
  const details = (doc: PickupDoc, facts: Facts = {}, slots = 0) => {
    const input = { doc, lk: lookups(facts), slots };
    return nodePickupDetails(input, selectStartable(input));
  };

  it('keeps the line while every slot is busy, and never waits for a slot', () => {
    const found = details({ nodes: [node('A-1', 1), node('A-2', 2)], edges: [], zones });
    expect(found.get('A-1')).toMatchObject({ line: 1, wait: null, place: 1, verdict: { kind: 'waiting', reason: { kind: 'no-slot' } } });
    expect(found.get('A-2')).toMatchObject({ line: 2, wait: null, place: 2 });
  });

  it('counts waiting issues in place but not in line', () => {
    const doc = { nodes: [node('A-1', 1), node('A-2', 2), node('A-3', 3)], edges: [edge('A-1', 'A-2')], zones };
    const found = details(doc);
    expect(found.get('A-2')).toMatchObject({ line: null, place: 2, wait: { kind: 'blocked-by', blockers: ['A-1'] }, blockers: ['A-1'] });
    expect(found.get('A-3')).toMatchObject({ line: 2, place: 3 });
  });

  it('names the zone-mate that is ahead in line as the holder', () => {
    const doc = { nodes: [node('A-1', 1, { zones: [ai('nav', 0.9)] }), node('A-2', 2, { zones: [ai('nav', 0.9)] })], edges: [], zones };
    const found = details(doc);
    expect(found.get('A-2')).toMatchObject({ line: null, wait: { kind: 'zone-busy', holder: 'A-1' }, heldZones: [{ zone: 'nav', holder: 'A-1' }] });
    expect(found.get('A-1')!.heldZones).toEqual([]);
  });

  it('gives an epic and an in-flight issue no place', () => {
    const doc = { nodes: [node('A-1', 1, { isEpic: true }), node('A-2', 2), node('A-3', 3)], edges: [], zones };
    const found = details(doc, { started: ['A-2'] });
    expect([found.get('A-1')!.place, found.get('A-2')!.place, found.get('A-3')!.place]).toEqual([null, null, 1]);
  });

  it('lists what a landing frees: not an issue with a second blocker, and one issue per zone', () => {
    const map = { zones: [ai('map', 0.9)] };
    const doc = {
      nodes: [node('A-1', 1, map), node('A-2', 2), node('A-3', 3, map), node('A-4', 4, map), node('A-5', 5)],
      edges: [edge('A-1', 'A-5'), edge('A-2', 'A-5')],
      zones,
    };
    const found = details(doc, { started: ['A-1', 'A-2'] });
    expect(found.get('A-1')!.frees).toEqual(['A-3']);
    expect(found.get('A-2')!.frees).toEqual([]);
  });

  it('frees a dependent whose zone is open, and holds one whose zone another issue has', () => {
    const doc = {
      nodes: [node('A-1', 1), node('A-2', 2, { zones: [ai('map', 0.9)] }), node('A-3', 3), node('A-4', 4, { zones: [ai('map', 0.9)] })],
      edges: [edge('A-1', 'A-3'), edge('A-1', 'A-4')],
      zones,
    };
    expect(details(doc, { started: ['A-1', 'A-2'] }).get('A-1')!.frees).toEqual(['A-3']);
  });

  it('frees nothing while another in-flight issue still holds the zone', () => {
    const doc = { nodes: ['A-1', 'A-2', 'A-3'].map((id, i) => node(id, i + 1, { zones: [ai('map', 0.9)] })), edges: [], zones };
    const found = details(doc, { started: ['A-1', 'A-2'] });
    expect([found.get('A-1')!.frees, found.get('A-2')!.frees]).toEqual([[], []]);
  });

  it('frees a dependent that then goes ahead of the issue now in line for its zone', () => {
    const doc = {
      nodes: [node('A-1', 1), node('A-2', 2, { zones: [ai('map', 0.9)] }), node('A-3', 3, { zones: [ai('map', 0.9)] })],
      edges: [edge('A-1', 'A-2')], zones,
    };
    const found = details(doc, { started: ['A-1'] });
    expect(found.get('A-3')!.line).toBe(1);
    expect(found.get('A-1')!.frees).toEqual(['A-2']);
  });

  it('marks a book item its lane holds back as bookHeld with no slot free', () => {
    const input = {
      doc: { nodes: [node('A-1', 1), node('A-2', 2)], edges: [], zones }, lk: lookups(), slots: 0,
      book: { items: ['A-1', 'A-2'], allows: (_issue: string, started: readonly string[]) => started.length === 0 },
    };
    const found = nodePickupDetails(input, selectStartable(input));
    expect([found.get('A-1')!.bookHeld, found.get('A-2')!.bookHeld]).toEqual([false, true]);
  });
});

describe('a merged blocker (PAN-8314)', () => {
  const chain = doc([node('PAN-A', 1), node('PAN-B', 2)], [edge('PAN-A', 'PAN-B')]);
  const constraint = (landing: BlockerLanding, facts: Facts = {}) => pickupConstraint('PAN-B', { doc: chain, lk: lookups({ landings: { 'PAN-A': landing }, ...facts }) });
  const select = (facts: Facts) => selectStartable({ doc: chain, lk: lookups({ started: ['PAN-A'], ...facts }), slots: 5 });

  it('releases its dependents once it has landed', () => {
    expect(select({ landings: { 'PAN-A': { state: 'landed' } } }).start.map((entry) => entry.issue)).toEqual(['PAN-B']);
    expect(constraint({ state: 'landed' })).toBeNull();
    expect(select({}).start).toEqual([]);
  });

  it.each<[BlockerLanding, string]>([
    [{ state: 'main-checking' }, 'PAN-A is merged and main is being checked'],
    [{ state: 'main-red' }, 'PAN-A is merged and main is red'],
    [{ state: 'main-unknown' }, 'PAN-A is merged and it is not known whether main is green'],
    [{ state: 'more-to-land', why: 'no merged pull request finishes it' }, 'PAN-A is merged in part: no merged pull request finishes it'],
    [{ state: 'taken-back' }, 'the merge of PAN-A was taken back'],
  ])('%j waits, and says so', (landing, clause) => {
    const reason = constraint(landing)!;
    expect(reason).toEqual({ kind: 'blocked-by', blockers: ['PAN-A'], landings: { 'PAN-A': landing } });
    expect(describeWaitReason(reason)).toBe(`Not startable yet: ${clause}.`);
  });

  it('keeps the closed rule without a landing, and says that a parked blocker is parked', () => {
    const reason = pickupConstraint('PAN-B', { doc: chain, lk: lookups() })!;
    expect(reason).toEqual({ kind: 'blocked-by', blockers: ['PAN-A'] });
    expect(describeWaitReason(reason)).toBe('Not startable yet: PAN-A must land first.');
    expect(describeWaitReason({ kind: 'blocked-by', blockers: ['PAN-A'], stalled: [{ issue: 'PAN-A', state: 'parked' }], landings: { 'PAN-A': { state: 'main-red' } } }))
      .toBe('Not startable yet: PAN-A is merged and main is red, and PAN-A is parked.');
  });

  it('never stops an issue that started, and names the blocker that was taken back, also a closed one', () => {
    const landings = { 'PAN-A': { state: 'taken-back' as const } };
    expect(constraint({ state: 'taken-back' }, { started: ['PAN-B'] })).toBeNull();
    for (const closed of [[], ['PAN-A']]) {
      const input = { doc: chain, lk: lookups({ landings, closed, started: ['PAN-B'] }), slots: 1 };
      expect(nodePickupDetails(input, selectStartable(input)).get('PAN-B')).toMatchObject({ blockers: closed.length ? [] : ['PAN-A'], takenBack: ['PAN-A'] });
    }
  });

  it('gives the landings of the blockers also for an issue that nobody released', () => {
    const input = { doc: chain, lk: lookups({ labels: { 'PAN-B': ['ready'] }, landings: { 'PAN-A': { state: 'main-red' } } }), slots: 1 };
    expect(nodePickupDetails(input, selectStartable(input)).get('PAN-B')).toMatchObject({ wait: null, landings: { 'PAN-A': { state: 'main-red' } }, takenBack: [] });
  });

  it('is expected to land before the second wave when only main is missing', () => {
    const waves = (landing: BlockerLanding) => computeWaves(chain, lookups({ started: ['PAN-A'], landed: ['PAN-A'], landings: { 'PAN-A': landing } }), 5).map((wave) => wave.map(({ issue, waitReason }) => [issue, waitReason]));
    expect(waves({ state: 'main-checking' })).toEqual([[['PAN-B', { kind: 'blocked-by', blockers: ['PAN-A'], landings: { 'PAN-A': { state: 'main-checking' } } }]]]);
    expect(waves({ state: 'more-to-land', why: 'w' })).toEqual([]);
    const lanes = computeLanes(chain, lookups({ started: ['PAN-A'], landed: ['PAN-A'], landings: { 'PAN-A': { state: 'main-red' } } }), 2);
    expect(lanes.blocks.map((block) => block.issue)).toEqual(['PAN-B']);
  });
});
