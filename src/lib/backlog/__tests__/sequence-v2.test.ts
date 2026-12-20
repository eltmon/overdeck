import { describe, it, expect } from 'vitest';
import { parseSequenceJson, isEnforcedEdge, ENFORCE_CONFIDENCE } from '../types.js';
import type { SequenceEdge } from '../types.js';
import { parseSequenceJson as parseSequenceJsonV1 } from './fixtures/parse-sequence-v1.js';
import sequenceV1Fixture from './fixtures/sequence-v1.json';

const BASE_NODE = {
  issue: 'PAN-1',
  rank: 1,
  size: 'M',
  importance: 'high',
  score: 80,
  condition: 'ok',
  why: 'Needed for the backlog system to function.',
  gate: 'auto',
  planning: 'auto',
};

const BASE_DOC = {
  version: 2,
  project: 'overdeck',
  generatedAt: '2026-12-20T00:00:00Z',
  model: 'claude-opus-5-5',
  pass: 'creation',
  openCount: 1,
  nodes: [BASE_NODE],
  edges: [],
};

describe('parseSequenceJson – version 1 to version 2 upgrade (AC-1)', () => {
  it('upgrades the ten-node version 1 fixture to version 2 with no informs edge', () => {
    const result = parseSequenceJson(sequenceV1Fixture);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.version).toBe(2);
    expect(result.doc.edges.some((e) => (e as { type: string }).type === 'informs')).toBe(false);
  });

  it('adds exactly one unblocks edge for each dependsOn pair, including the pair whose edge was removed', () => {
    const result = parseSequenceJson(sequenceV1Fixture);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const unblocksBetween = (from: string, to: string) =>
      result.doc.edges.filter((e) => e.from === from && e.to === to && e.type === 'unblocks');

    // PAN-570 dependsOn PAN-2642: already had an explicit unblocks edge in the fixture.
    expect(unblocksBetween('PAN-2642', 'PAN-570')).toHaveLength(1);
    // PAN-2932 dependsOn PAN-2337: already had an explicit unblocks edge in the fixture.
    expect(unblocksBetween('PAN-2337', 'PAN-2932')).toHaveLength(1);
    // PAN-2957 dependsOn PAN-2337: the fixture's edge for this pair was deleted (D-7 setup);
    // the upgrade must synthesize exactly one ai-inferred edge at confidence 0.7.
    const synthesized = unblocksBetween('PAN-2337', 'PAN-2957');
    expect(synthesized).toHaveLength(1);
    expect(synthesized[0]?.source).toBe('ai-inferred');
    expect(synthesized[0]?.confidence).toBe(0.7);
  });

  it('round-trips the dependsOn mirror from the derived edges', () => {
    const result = parseSequenceJson(sequenceV1Fixture);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byIssue = new Map(result.doc.nodes.map((n) => [n.issue, n]));
    expect(byIssue.get('PAN-570')?.dependsOn).toEqual(['PAN-2642']);
    expect(byIssue.get('PAN-2932')?.dependsOn).toEqual(['PAN-2337']);
    expect(byIssue.get('PAN-2957')?.dependsOn).toEqual(['PAN-2337']);
  });

  it('a version 2 write of this fixture still passes the frozen version 1 parser (AC-5)', () => {
    const result = parseSequenceJson(sequenceV1Fixture);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(parseSequenceJsonV1(result.doc).ok).toBe(true);
  });
});

describe('the frozen version 1 parser still reads version 2 output (AC-5, NFR-1)', () => {
  it('accepts a version 2 document with a zone catalog and a dismissed edge', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [
        { ...BASE_NODE, zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1 }] },
        { ...BASE_NODE, issue: 'PAN-2' },
      ],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(parseSequenceJsonV1(result.doc).ok).toBe(true);
  });
});

describe('parseSequenceJson – informs is always dropped (D-4)', () => {
  it('drops an informs edge from a version 1 document without error', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      version: 1,
      nodes: [{ ...BASE_NODE, dependsOn: [] }],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'informs', source: 'ai-inferred', confidence: 0.7 }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.edges).toHaveLength(0);
  });

  it('drops an informs edge from a version 2 document without error', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'informs', source: 'ai-inferred', confidence: 0.7 }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.edges).toHaveLength(0);
  });

  it('still rejects an edge type that is neither informs nor a valid type', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'requires', source: 'ai-inferred', confidence: 0.7 }],
    });
    expect(result.ok).toBe(false);
  });
});

describe('isEnforcedEdge (AC-3)', () => {
  const edge = (overrides: Partial<SequenceEdge>): SequenceEdge => ({
    from: 'PAN-1',
    to: 'PAN-2',
    type: 'unblocks',
    source: 'ai-inferred',
    confidence: 1,
    ...overrides,
  });

  it('is false for an ai-inferred edge just below the confidence threshold', () => {
    expect(isEnforcedEdge(edge({ confidence: 0.69 }))).toBe(false);
  });

  it('is true for an ai-inferred edge at the confidence threshold', () => {
    expect(isEnforcedEdge(edge({ confidence: ENFORCE_CONFIDENCE }))).toBe(true);
  });

  it('is false for a dismissed operator edge', () => {
    expect(isEnforcedEdge(edge({ source: 'operator', confidence: 1, dismissed: true }))).toBe(false);
  });

  it('is true for an operator edge that is not dismissed', () => {
    expect(isEnforcedEdge(edge({ source: 'operator', confidence: 1 }))).toBe(true);
  });

  it('is true for a github-ref edge regardless of confidence', () => {
    expect(isEnforcedEdge(edge({ source: 'github-ref', confidence: 0.1 }))).toBe(true);
  });

  it('is false for a contains edge', () => {
    expect(isEnforcedEdge(edge({ type: 'contains', source: 'operator', confidence: 1 }))).toBe(false);
  });
});

describe('parseSequenceJson – version 2 ignores dependsOn (D-6, AC-2)', () => {
  it('a node listing dependsOn with no matching edge parses with an empty dependsOn', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      nodes: [{ ...BASE_NODE, dependsOn: ['PAN-9'] }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.nodes[0]?.dependsOn).toEqual([]);
  });

  it('a version 2 node may omit dependsOn entirely', () => {
    const result = parseSequenceJson({ ...BASE_DOC, nodes: [BASE_NODE] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.nodes[0]?.dependsOn).toEqual([]);
  });

  it('rejects a present but malformed dependsOn even in version 2', () => {
    const result = parseSequenceJson({ ...BASE_DOC, nodes: [{ ...BASE_NODE, dependsOn: [1] }] });
    expect(result.ok).toBe(false);
  });
});

describe('parseSequenceJson – zone catalog validation (AC-4)', () => {
  it('rejects a non-kebab-case zone id', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      zones: [{ id: 'Not_Kebab', title: 'Bad', paths: ['src/**'], source: 'operator' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('zones[0].id');
  });

  it('rejects a duplicate zone id', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      zones: [
        { id: 'dup-zone', title: 'First', paths: ['src/a/**'], source: 'operator' },
        { id: 'dup-zone', title: 'Second', paths: ['src/b/**'], source: 'ai-inferred' },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('zones[1].id');
  });

  it('rejects a zone without paths', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      zones: [{ id: 'no-paths', title: 'No paths', paths: [], source: 'operator' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('zones[0].paths');
  });

  it('rejects a zone with a missing title', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      zones: [{ id: 'ok-id', paths: ['src/**'], source: 'operator' }],
    });
    expect(result.ok).toBe(false);
  });

  it('accepts a well-formed zone catalog and defaults missing zones to []', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'ai-inferred' }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.zones).toHaveLength(1);
  });

  it('defaults a missing top-level zones array to []', () => {
    const result = parseSequenceJson(BASE_DOC);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.zones).toEqual([]);
  });

  it('rejects a null zone catalog entry with a parse error, not a thrown exception (review finding)', () => {
    const result = parseSequenceJson({ ...BASE_DOC, zones: [null] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('zones[0]');
  });
});

describe('parseSequenceJson – node zone membership validation (AC-4)', () => {
  it('rejects excluded: true on a non-operator zone entry', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      nodes: [{ ...BASE_NODE, zones: [{ zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.8, excluded: true }] }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('nodes[0].zones[0].excluded');
  });

  it('accepts excluded: true on an operator zone entry', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      nodes: [{ ...BASE_NODE, zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1, excluded: true }] }],
    });
    expect(result.ok).toBe(true);
  });

  it('rejects a zone entry confidence outside 0-1', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      nodes: [{ ...BASE_NODE, zones: [{ zone: 'dashboard-server', source: 'ai-inferred', confidence: 1.5 }] }],
    });
    expect(result.ok).toBe(false);
  });

  it('defaults a missing node zones array to []', () => {
    const result = parseSequenceJson({ ...BASE_DOC, nodes: [BASE_NODE] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.nodes[0]?.zones).toEqual([]);
  });

  it('rejects a null node zone entry with a parse error, not a thrown exception (review finding)', () => {
    const result = parseSequenceJson({ ...BASE_DOC, nodes: [{ ...BASE_NODE, zones: [null] }] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('nodes[0].zones[0]');
  });
});

describe('parseSequenceJson – edge dismissed validation (AC-4)', () => {
  it('rejects dismissed: true on a non-operator edge', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      nodes: [{ ...BASE_NODE }, { ...BASE_NODE, issue: 'PAN-2' }],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9, dismissed: true }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('edges[0].dismissed');
  });

  it('accepts dismissed: true on an operator edge', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      nodes: [{ ...BASE_NODE }, { ...BASE_NODE, issue: 'PAN-2' }],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.edges[0]?.dismissed).toBe(true);
  });

  it('omits dismissed from the parsed edge when false', () => {
    const result = parseSequenceJson({
      ...BASE_DOC,
      nodes: [{ ...BASE_NODE }, { ...BASE_NODE, issue: 'PAN-2' }],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: false }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.edges[0]?.dismissed).toBeUndefined();
  });
});
