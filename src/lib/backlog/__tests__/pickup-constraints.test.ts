/**
 * PAN-6395: pickup respects hard dependencies and conflict zones.
 * Fixtures are built here; lookups come from plain maps.
 */
import { describe, expect, it } from 'vitest';

import {
  effectiveZones,
  pickupOrder,
  suggestedZones,
  unsatisfiedBlockers,
  zoneHolders,
  type ClassifyLookups,
  type PickupDoc,
} from '../pickup.js';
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
