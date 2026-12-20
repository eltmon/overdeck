import { describe, it, expect } from 'vitest';
import { epicMembers, canonicalizeSequence, mergeOperatorState, findDependencyCycle, SequenceCycleError } from '../sequence-canonical.js';
import type { SequenceDoc, SequenceEdge, SequenceNode } from '../types.js';

function node(overrides: Partial<SequenceNode> & { issue: string }): SequenceNode {
  return {
    rank: 1,
    size: 'M',
    importance: 'high',
    score: 50,
    condition: 'ok',
    dependsOn: [],
    zones: [],
    why: 'Why.',
    gate: 'auto',
    planning: 'auto',
    ...overrides,
  };
}

function baseDoc(overrides: Partial<SequenceDoc>): SequenceDoc {
  return {
    version: 1,
    project: 'overdeck',
    generatedAt: '2026-12-20T00:00:00Z',
    model: 'claude-opus-5-5',
    pass: 'creation',
    openCount: 1,
    zones: [],
    nodes: [],
    edges: [],
    ...overrides,
  };
}

describe('epicMembers', () => {
  it('collects members at any depth through contains edges', () => {
    const edges: SequenceEdge[] = [
      { from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 },
      { from: 'PAN-2', to: 'PAN-3', type: 'contains', source: 'github-ref', confidence: 1 },
    ];
    const members = epicMembers(edges);
    expect(members.get('PAN-1')).toEqual(new Set(['PAN-2', 'PAN-3']));
    expect(members.get('PAN-2')).toEqual(new Set(['PAN-3']));
  });

  it('stops on a repeated id so a contains loop ends', () => {
    const edges: SequenceEdge[] = [
      { from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 },
      { from: 'PAN-2', to: 'PAN-1', type: 'contains', source: 'github-ref', confidence: 1 },
    ];
    const members = epicMembers(edges);
    expect(members.get('PAN-1')).toEqual(new Set(['PAN-2', 'PAN-1']));
    expect(members.get('PAN-2')).toEqual(new Set(['PAN-1', 'PAN-2']));
  });

  it('ignores unblocks edges', () => {
    const edges: SequenceEdge[] = [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }];
    expect(epicMembers(edges).size).toBe(0);
  });
});

describe('canonicalizeSequence – (c) drop non-operator duplicate of an operator edge', () => {
  it('drops an ai-inferred edge with the same from/to/type as an operator edge', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 },
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0]?.source).toBe('operator');
  });

  it('keeps a non-operator edge of a different type between the same pair', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1, isEpic: true }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 },
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.edges).toHaveLength(2);
  });
});

describe('canonicalizeSequence – (d) drop a dangling non-operator unblocks edge', () => {
  it('drops a non-operator unblocks edge whose from is not a node', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-2', rank: 1 })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 }],
    });
    expect(canonicalizeSequence(doc).edges).toHaveLength(0);
  });

  it('keeps an operator unblocks edge even with a dangling endpoint', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-2', rank: 1 })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }],
    });
    expect(canonicalizeSequence(doc).edges).toHaveLength(1);
  });

  it('drops the non-operator dangling edge while the operator edge to the same missing issue survives (canonicalize-sequence.ac3)', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-2', rank: 1 })],
      edges: [
        { from: 'PAN-2', to: 'PAN-99', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 },
        { from: 'PAN-1', to: 'PAN-99', type: 'unblocks', source: 'operator', confidence: 1 },
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.edges).toEqual([{ from: 'PAN-1', to: 'PAN-99', type: 'unblocks', source: 'operator', confidence: 1 }]);
  });
});

describe('canonicalizeSequence – (d2) FR-30 drop an epic/member unblocks edge', () => {
  it('drops a non-operator unblocks edge from an epic to its own member', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1, isEpic: true }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 },
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'github-ref', confidence: 0.95 },
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.edges.filter((e) => e.type === 'unblocks')).toHaveLength(0);
    expect(result.edges.filter((e) => e.type === 'contains')).toHaveLength(1);
  });

  it('drops the edge in the other direction too (member to epic)', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1, isEpic: true }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 },
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.edges.filter((e) => e.type === 'unblocks')).toHaveLength(0);
  });

  it('keeps an operator unblocks edge between an epic and its member', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1, isEpic: true }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 },
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.edges.filter((e) => e.type === 'unblocks')).toHaveLength(1);
  });

  it('drops a non-operator unblocks edge reaching a member through a nested epic (canonicalize-sequence.ac4)', () => {
    const doc = baseDoc({
      nodes: [
        node({ issue: 'PAN-1', rank: 1, isEpic: true }),
        node({ issue: 'PAN-2', rank: 2, isEpic: true }),
        node({ issue: 'PAN-3', rank: 3 }),
      ],
      edges: [
        // PAN-1 contains PAN-2 (a nested epic), which contains PAN-3.
        { from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-3', type: 'contains', source: 'github-ref', confidence: 1 },
        { from: 'PAN-1', to: 'PAN-3', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 },
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.edges.filter((e) => e.type === 'unblocks')).toHaveLength(0);
    expect(result.edges.filter((e) => e.type === 'contains')).toHaveLength(2);
  });
});

describe('canonicalizeSequence – (e) drop a node zone entry missing from the catalog', () => {
  it('drops a node zone entry whose zone id is not in the catalog', () => {
    const doc = baseDoc({
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [
        node({
          issue: 'PAN-1',
          rank: 1,
          zones: [
            { zone: 'dashboard-server', source: 'operator', confidence: 1 },
            { zone: 'deleted-zone', source: 'ai-inferred', confidence: 0.8 },
          ],
        }),
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'operator', confidence: 1 }]);
  });
});

describe('canonicalizeSequence – (f) renumber ranks 1..N', () => {
  it('sorts by rank, then score descending, then issue id', () => {
    const doc = baseDoc({
      nodes: [
        node({ issue: 'PAN-3', rank: 5, score: 50 }),
        node({ issue: 'PAN-1', rank: 5, score: 90 }),
        node({ issue: 'PAN-2', rank: 1, score: 10 }),
      ],
    });
    const result = canonicalizeSequence(doc);
    const byRank = [...result.nodes].sort((a, b) => a.rank - b.rank);
    expect(byRank.map((n) => n.issue)).toEqual(['PAN-2', 'PAN-1', 'PAN-3']);
    expect(byRank.map((n) => n.rank)).toEqual([1, 2, 3]);
  });

  it('keeps ranks unique even when an issue is listed twice', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 }), node({ issue: 'PAN-1', rank: 1 })],
    });
    const result = canonicalizeSequence(doc);
    expect(result.nodes.map((n) => n.rank).sort()).toEqual([1, 2]);
  });

  it('ranks 3, 3, 3.5 and 7 become 1, 2, 3 and 4, a rank tie resolves by higher score (canonicalize-sequence.ac1)', () => {
    const doc = baseDoc({
      nodes: [
        node({ issue: 'PAN-5', rank: 3, score: 50 }),
        node({ issue: 'PAN-2', rank: 3, score: 80 }),
        node({ issue: 'PAN-9', rank: 3.5, score: 10 }),
        node({ issue: 'PAN-1', rank: 7, score: 99 }),
      ],
    });
    const result = canonicalizeSequence(doc);
    const byRank = [...result.nodes].sort((a, b) => a.rank - b.rank);
    expect(byRank.map((n) => n.rank)).toEqual([1, 2, 3, 4]);
    // PAN-2 (score 80) ranks ahead of PAN-5 (score 50) despite the rank-3 tie.
    expect(byRank.map((n) => n.issue)).toEqual(['PAN-2', 'PAN-5', 'PAN-9', 'PAN-1']);
  });

  it('an equal rank and score resolves by lower issue number (canonicalize-sequence.ac1)', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-5', rank: 3, score: 50 }), node({ issue: 'PAN-2', rank: 3, score: 50 })],
    });
    const result = canonicalizeSequence(doc);
    const byRank = [...result.nodes].sort((a, b) => a.rank - b.rank);
    expect(byRank.map((n) => n.issue)).toEqual(['PAN-2', 'PAN-5']);
  });
});

describe('canonicalizeSequence – (g) dependsOn mirror and version', () => {
  it('always returns version 2', () => {
    const doc = baseDoc({ version: 1, nodes: [node({ issue: 'PAN-1', rank: 1 })] });
    expect(canonicalizeSequence(doc).version).toBe(2);
  });

  it('derives dependsOn from the remaining enforced edges, ignoring the input value', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1, dependsOn: ['PAN-9'] }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [{ from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'operator', confidence: 1 }],
    });
    const result = canonicalizeSequence(doc);
    expect(result.nodes.find((n) => n.issue === 'PAN-1')?.dependsOn).toEqual(['PAN-2']);
  });
});

describe('mergeOperatorState', () => {
  it('a submission that omits a prior operator zone, zone entry and dismissed edge keeps all three unchanged (preserve-operator-state.ac1)', () => {
    const prior = baseDoc({
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [node({ issue: 'PAN-1', rank: 1, zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1 }] })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }],
    });
    const submission = baseDoc({
      zones: [],
      nodes: [node({ issue: 'PAN-1', rank: 1, zones: [] })],
      edges: [],
    });
    const result = mergeOperatorState(prior, submission);
    expect(result.zones).toEqual(prior.zones);
    expect(result.nodes[0]?.zones).toEqual(prior.nodes[0]?.zones);
    expect(result.edges).toEqual(prior.edges);
  });

  it('drops a submitted operator edge the prior file does not have (preserve-operator-state.ac2)', () => {
    const prior = baseDoc({ nodes: [node({ issue: 'PAN-1', rank: 1 })], edges: [] });
    const submission = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }],
    });
    const result = mergeOperatorState(prior, submission);
    expect(result.edges).toEqual([]);
  });

  it('keeps a submission non-operator edge', () => {
    const prior = baseDoc({ nodes: [node({ issue: 'PAN-1', rank: 1 })], edges: [] });
    const submission = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 })],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 }],
    });
    const result = mergeOperatorState(prior, submission);
    expect(result.edges).toEqual(submission.edges);
  });

  it('keeps a prior ai-inferred zone that a kept operator zone entry names, even when the submission omits it (preserve-operator-state.ac3, D-3)', () => {
    const prior = baseDoc({
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
      nodes: [node({ issue: 'PAN-1', rank: 1, zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1 }] })],
    });
    const submission = baseDoc({ zones: [], nodes: [node({ issue: 'PAN-1', rank: 1, zones: [] })] });
    const result = mergeOperatorState(prior, submission);
    expect(result.zones).toEqual(prior.zones);
    expect(result.nodes[0]?.zones).toEqual([{ zone: 'dashboard-server', source: 'operator', confidence: 1 }]);
  });

  it('drops a prior ai-inferred zone that no kept operator zone entry names', () => {
    const prior = baseDoc({
      zones: [{ id: 'orphan-zone', title: 'Orphan', paths: ['src/orphan/**'], source: 'ai-inferred' }],
      nodes: [node({ issue: 'PAN-1', rank: 1 })],
    });
    const submission = baseDoc({ zones: [], nodes: [node({ issue: 'PAN-1', rank: 1 })] });
    expect(mergeOperatorState(prior, submission).zones).toEqual([]);
  });

  it('keeps a submission ai-inferred zone alongside a prior operator zone entry for the same zone', () => {
    const prior = baseDoc({
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [node({ issue: 'PAN-1', rank: 1, zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1, excluded: true }] })],
    });
    const submission = baseDoc({
      zones: [{ id: 'dashboard-server', title: 'Dashboard server (ai)', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
      nodes: [node({ issue: 'PAN-1', rank: 1, zones: [{ zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 }] })],
    });
    const result = mergeOperatorState(prior, submission);
    // The prior operator zone wins in the catalog (operator zones come first and are not overwritten).
    expect(result.zones).toEqual(prior.zones);
    // Both the kept operator exclusion and the fresh AI guess are stored.
    expect(result.nodes[0]?.zones).toEqual([
      { zone: 'dashboard-server', source: 'operator', confidence: 1, excluded: true },
      { zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8 },
    ]);
  });
});

describe('findDependencyCycle', () => {
  it('returns null when there is no cycle', () => {
    const edges: SequenceEdge[] = [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }];
    expect(findDependencyCycle(edges)).toBeNull();
  });

  it('finds a two-node cycle, rotated to start at the lowest issue number', () => {
    const edges: SequenceEdge[] = [
      { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'operator', confidence: 1 },
      { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
    ];
    expect(findDependencyCycle(edges)).toEqual(['PAN-1', 'PAN-2', 'PAN-1']);
  });

  it('a self edge returns [A, A]', () => {
    const edges: SequenceEdge[] = [{ from: 'PAN-1', to: 'PAN-1', type: 'unblocks', source: 'operator', confidence: 1 }];
    expect(findDependencyCycle(edges)).toEqual(['PAN-1', 'PAN-1']);
  });

  it('ignores a dismissed edge when looking for a cycle (cycle-refusal.ac4)', () => {
    const edges: SequenceEdge[] = [
      { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true },
      { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
    ];
    expect(findDependencyCycle(edges)).toBeNull();
  });

  it('ignores an ai-inferred edge below the enforcement threshold (cycle-refusal.ac4)', () => {
    const edges: SequenceEdge[] = [
      { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'ai-inferred', confidence: 0.6 },
      { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
    ];
    expect(findDependencyCycle(edges)).toBeNull();
  });

  it('ignores a contains edge', () => {
    const edges: SequenceEdge[] = [
      { from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 },
      { from: 'PAN-2', to: 'PAN-1', type: 'contains', source: 'github-ref', confidence: 1 },
    ];
    expect(findDependencyCycle(edges)).toBeNull();
  });
});

describe('SequenceCycleError', () => {
  it('formats the message from the cycle', () => {
    const e = new SequenceCycleError(['PAN-1', 'PAN-2', 'PAN-1']);
    expect(e.message).toBe('dependency cycle: PAN-1 \u2192 PAN-2 \u2192 PAN-1');
    expect(e.cycle).toEqual(['PAN-1', 'PAN-2', 'PAN-1']);
  });
});

describe('canonicalizeSequence – refuses a dependency cycle (D-8)', () => {
  it('throws SequenceCycleError when a prior operator edge plus a new ai-inferred edge close a loop (cycle-refusal.ac3)', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'github-ref', confidence: 1 },
      ],
    });
    expect(() => canonicalizeSequence(doc)).toThrow(SequenceCycleError);
  });

  it('writes nothing to disk; the thrown error carries the rotated cycle', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-2', rank: 1 }), node({ issue: 'PAN-1', rank: 2 })],
      edges: [
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
      ],
    });
    try {
      canonicalizeSequence(doc);
      expect.unreachable('expected canonicalizeSequence to throw');
    } catch (e) {
      expect(e).toBeInstanceOf(SequenceCycleError);
      expect((e as SequenceCycleError).cycle).toEqual(['PAN-1', 'PAN-2', 'PAN-1']);
    }
  });

  it('does not throw when the loop is closed only by a dismissed edge (cycle-refusal.ac4)', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true },
      ],
    });
    expect(() => canonicalizeSequence(doc)).not.toThrow();
  });

  it('does not throw when the loop is closed only by an ai-inferred edge at 0.6 (cycle-refusal.ac4)', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'ai-inferred', confidence: 0.6 },
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.edges).toHaveLength(2);
  });

  it('does not throw for a cycle through an issue that is no longer a node (review finding: closed-issue dangling edge)', () => {
    // PAN-1 -> PAN-3 -> PAN-2 (operator), PAN-3 closed and left the sequence,
    // and a pass submits PAN-2 -> PAN-1. Without PAN-3 as a live node, there
    // is no real cycle among PAN-1/PAN-2 — the dangling operator edges block
    // nothing.
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 }), node({ issue: 'PAN-2', rank: 2 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-3', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-3', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-1', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 },
      ],
    });
    expect(() => canonicalizeSequence(doc)).not.toThrow();
  });

  it('still refuses a real cycle among edges whose endpoints are all live nodes', () => {
    const doc = baseDoc({
      nodes: [node({ issue: 'PAN-1', rank: 1 }), node({ issue: 'PAN-2', rank: 2 }), node({ issue: 'PAN-3', rank: 3 })],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-3', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-3', to: 'PAN-1', type: 'unblocks', source: 'operator', confidence: 1 },
      ],
    });
    expect(() => canonicalizeSequence(doc)).toThrow(SequenceCycleError);
  });
});

describe('canonicalizeSequence – canonical zone order (review finding: resubmit is not a no-op with mixed zones)', () => {
  it('sorts the zone catalog by id regardless of submission order', () => {
    const doc = baseDoc({
      zones: [
        { id: 'zone-b', title: 'B', paths: ['src/b/**'], source: 'operator' },
        { id: 'zone-a', title: 'A', paths: ['src/a/**'], source: 'ai-inferred' },
      ],
    });
    expect(canonicalizeSequence(doc).zones.map((z) => z.id)).toEqual(['zone-a', 'zone-b']);
  });

  it('sorts a node\'s zones by zone id then source, regardless of submission order', () => {
    const doc = baseDoc({
      zones: [
        { id: 'zone-a', title: 'A', paths: ['src/a/**'], source: 'operator' },
        { id: 'zone-b', title: 'B', paths: ['src/b/**'], source: 'operator' },
      ],
      nodes: [
        node({
          issue: 'PAN-1',
          rank: 1,
          // Submitted with the AI entry for zone-a ahead of the operator
          // entry for zone-b — mergeOperatorState puts operator entries
          // first per zone, but across different zones nothing orders them.
          zones: [
            { zone: 'zone-a', source: 'ai-inferred', confidence: 0.8 },
            { zone: 'zone-b', source: 'operator', confidence: 1 },
            { zone: 'zone-a', source: 'operator', confidence: 1 },
          ],
        }),
      ],
    });
    const result = canonicalizeSequence(doc);
    expect(result.nodes[0]?.zones).toEqual([
      { zone: 'zone-a', source: 'ai-inferred', confidence: 0.8 },
      { zone: 'zone-a', source: 'operator', confidence: 1 },
      { zone: 'zone-b', source: 'operator', confidence: 1 },
    ]);
  });

  it('produces the same zone order from two submissions that differ only in array order (idempotent canonicalization)', () => {
    const zones = [
      { id: 'zone-a', title: 'A', paths: ['src/a/**'], source: 'ai-inferred' as const },
      { id: 'zone-b', title: 'B', paths: ['src/b/**'], source: 'operator' as const },
    ];
    const nodeZones = [
      { zone: 'zone-b', source: 'operator' as const, confidence: 1 },
      { zone: 'zone-a', source: 'ai-inferred' as const, confidence: 0.8 },
    ];
    const docA = baseDoc({ zones, nodes: [node({ issue: 'PAN-1', rank: 1, zones: nodeZones })] });
    const docB = baseDoc({ zones: [...zones].reverse(), nodes: [node({ issue: 'PAN-1', rank: 1, zones: [...nodeZones].reverse() })] });

    const resultA = canonicalizeSequence(docA);
    const resultB = canonicalizeSequence(docB);
    expect(resultA.zones).toEqual(resultB.zones);
    expect(resultA.nodes[0]?.zones).toEqual(resultB.nodes[0]?.zones);
  });
});
